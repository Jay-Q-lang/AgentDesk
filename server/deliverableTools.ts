import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import type { DeliverableCheckResult, DeliverableImageCheck } from "./types.ts";
import { runShellCommand } from "./worktree.ts";
import { createZipBuffer, ZipReader, type ZipEntryInput } from "./zipUtil.ts";

const MIN_IMAGE_BYTES = 200;
const MAX_PNG_INFLATE_BYTES = 48 * 1024 * 1024;
const MAX_DOCX_IMAGE_WIDTH_EMU = 5_303_520; // 5.8 inches (fits A4 1-inch margins cleanly)
const MAX_DOCX_IMAGE_HEIGHT_EMU = 6_400_800; // 7.0 inches
const EMU_PER_PX_96DPI = 9525; // 914400 / 96

const PLACEHOLDER_PATTERNS: RegExp[] = [
  /\[[^\]]*(?:请自行|此处|待补|插入|粘贴|附上)[^\]]*(?:截图|图片|运行结果|图表)[^\]]*\]/gi,
  /（[^）]*(?:请自行|此处|待补|插入)[^）]*(?:截图|图片)[^）]*）/gi,
  /TODO\s*[:：]?\s*(?:截图|插图|screenshot|image)/gi,
  /placeholder\.(?:png|jpg|jpeg)/gi,
];

function detectImageFormat(buf: Buffer): "png" | "jpeg" | "webp" | "gif" | "unknown" {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "png";
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) {
    return "jpeg";
  }
  if (buf.length >= 6 && buf.subarray(0, 4).toString("ascii") === "GIF8") {
    return "gif";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "webp";
  }
  return "unknown";
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function parseJpegDimensions(buf: Buffer): { width?: number; height?: number } {
  let offset = 2;
  while (offset + 4 <= buf.length) {
    while (offset < buf.length && buf[offset] !== 0xff) offset++;
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) break;
    const marker = buf[offset++];
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) break;
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 7) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      return { width, height };
    }
    offset += segLen;
  }
  return {};
}

function parseWebpDimensions(buf: Buffer): { width?: number; height?: number } {
  if (buf.length < 30) return {};
  const chunk = buf.subarray(12, 16).toString("ascii");
  if (chunk === "VP8 " && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    return {
      width: buf.readUInt16LE(26) & 0x3fff,
      height: buf.readUInt16LE(28) & 0x3fff,
    };
  }
  if (chunk === "VP8L" && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >>> 14) & 0x3fff) + 1,
    };
  }
  if (chunk === "VP8X") {
    return {
      width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)),
      height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)),
    };
  }
  return {};
}

interface PngAnalysis {
  width?: number;
  height?: number;
  looksBlank?: boolean;
  issue?: string;
}

function analyzePng(buf: Buffer): PngAnalysis {
  if (buf.length < 33 || buf.subarray(12, 16).toString("ascii") !== "IHDR") {
    return { looksBlank: true, issue: "PNG 文件头损坏（缺少 IHDR）" };
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  const interlace = buf[28];

  if (width < 40 || height < 24) {
    return { width, height, looksBlank: true, issue: "图片疑似纯色白屏/黑屏或无效空图" };
  }

  // Only decode 8-bit non-interlaced grayscale/RGB/RGBA/indexed PNGs for 0-quota blank detection
  if (bitDepth !== 8 || interlace !== 0) {
    return { width, height, looksBlank: false };
  }
  const bppByColorType: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = bppByColorType[colorType];
  if (!bpp) {
    return { width, height, looksBlank: false };
  }

  const idatChunks: Buffer[] = [];
  let palette: Buffer | null = null;
  let pos = 8;
  while (pos + 12 <= buf.length) {
    const chunkLen = buf.readUInt32BE(pos);
    const chunkType = buf.subarray(pos + 4, pos + 8).toString("ascii");
    const dataStart = pos + 8;
    const dataEnd = dataStart + chunkLen;
    if (dataEnd + 4 > buf.length) break;
    if (chunkType === "IDAT") {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (chunkType === "PLTE") {
      palette = buf.subarray(dataStart, dataEnd);
    } else if (chunkType === "IEND") {
      break;
    }
    pos = dataEnd + 4;
  }

  if (idatChunks.length === 0) {
    return { width, height, looksBlank: true, issue: "PNG 缺少图像数据（IDAT）" };
  }

  const stride = width * bpp;
  const rowBytes = 1 + stride;
  const expectedBytes = height * rowBytes;
  if (expectedBytes > MAX_PNG_INFLATE_BYTES) {
    // Very large image (>48MB raw) — skip pixel sampling to keep memory bounded
    return { width, height, looksBlank: false };
  }

  let raw: Buffer;
  try {
    raw = zlib.inflateSync(Buffer.concat(idatChunks), { maxOutputLength: MAX_PNG_INFLATE_BYTES });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ERR_BUFFER_TOO_LARGE") {
      return { width, height, looksBlank: false };
    }
    return { width, height, looksBlank: true, issue: "PNG 压缩数据损坏，无法解压" };
  }

  if (raw.length < expectedBytes) {
    return { width, height, looksBlank: true, issue: "PNG 图像数据截断不完整" };
  }

  const prevRow = new Uint8Array(stride);
  const curRow = new Uint8Array(stride);

  const stepY = Math.max(1, Math.floor(height / 45));
  const stepX = Math.max(1, Math.floor(width / 45));

  let minR = 255;
  let maxR = 0;
  let minG = 255;
  let maxG = 0;
  let minB = 255;
  let maxB = 0;
  const buckets = new Set<number>();

  for (let y = 0; y < height; y++) {
    const rowStart = y * rowBytes;
    const filter = raw[rowStart];
    const dataOffset = rowStart + 1;

    switch (filter) {
      case 0: // None
        for (let x = 0; x < stride; x++) {
          curRow[x] = raw[dataOffset + x];
        }
        break;
      case 1: // Sub
        for (let x = 0; x < stride; x++) {
          const left = x >= bpp ? curRow[x - bpp] : 0;
          curRow[x] = (raw[dataOffset + x] + left) & 0xff;
        }
        break;
      case 2: // Up
        for (let x = 0; x < stride; x++) {
          curRow[x] = (raw[dataOffset + x] + prevRow[x]) & 0xff;
        }
        break;
      case 3: // Average
        for (let x = 0; x < stride; x++) {
          const left = x >= bpp ? curRow[x - bpp] : 0;
          const up = prevRow[x];
          curRow[x] = (raw[dataOffset + x] + ((left + up) >> 1)) & 0xff;
        }
        break;
      case 4: // Paeth
        for (let x = 0; x < stride; x++) {
          const a = x >= bpp ? curRow[x - bpp] : 0;
          const b = prevRow[x];
          const c = x >= bpp ? prevRow[x - bpp] : 0;
          curRow[x] = (raw[dataOffset + x] + paethPredictor(a, b, c)) & 0xff;
        }
        break;
      default:
        return { width, height, looksBlank: true, issue: `PNG 扫描行过滤类型无效 (${filter})` };
    }

    if (y % stepY === 0) {
      for (let px = 0; px < width; px += stepX) {
        const idx = px * bpp;
        let r = 0;
        let g = 0;
        let b = 0;
        if (colorType === 0 || colorType === 4) {
          r = g = b = curRow[idx];
        } else if (colorType === 3) {
          const pIdx = curRow[idx] * 3;
          if (palette && pIdx + 2 < palette.length) {
            r = palette[pIdx];
            g = palette[pIdx + 1];
            b = palette[pIdx + 2];
          } else {
            r = g = b = curRow[idx];
          }
        } else {
          r = curRow[idx];
          g = curRow[idx + 1];
          b = curRow[idx + 2];
        }

        if (r < minR) minR = r;
        if (r > maxR) maxR = r;
        if (g < minG) minG = g;
        if (g > maxG) maxG = g;
        if (b < minB) minB = b;
        if (b > maxB) maxB = b;

        const bucket = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
        buckets.add(bucket);
      }
    }

    prevRow.set(curRow);
  }

  const spread = Math.max(maxR - minR, maxG - minG, maxB - minB);
  const looksBlank = buckets.size <= 2 || (spread < 6 && buckets.size <= 3);
  if (looksBlank) {
    return {
      width,
      height,
      looksBlank: true,
      issue: "图片疑似纯色白屏/黑屏或无效空图",
    };
  }

  return { width, height, looksBlank: false };
}

/**
 * Inspects an image file on disk for validity, format, real pixel dimensions,
 * and 0-quota blank/solid-color detection (for PNG screenshots).
 */
export function inspectImageFile(filePath: string, ref?: string): DeliverableImageCheck {
  const displayRef = ref ?? filePath;
  const resolvedPath = filePath ? path.resolve(filePath) : null;
  if (!resolvedPath || !fs.existsSync(resolvedPath)) {
    return {
      ref: displayRef,
      resolvedPath,
      exists: false,
      issue: `图片文件不存在: ${displayRef}`,
    };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolvedPath);
  } catch {
    return {
      ref: displayRef,
      resolvedPath,
      exists: false,
      issue: `无法读取图片文件: ${displayRef}`,
    };
  }

  if (!stat.isFile()) {
    return {
      ref: displayRef,
      resolvedPath,
      exists: false,
      issue: `目标路径不是文件: ${displayRef}`,
    };
  }

  const buf = fs.readFileSync(resolvedPath);
  const bytes = buf.length;
  const format = detectImageFormat(buf);

  if (bytes < MIN_IMAGE_BYTES) {
    return {
      ref: displayRef,
      resolvedPath,
      exists: true,
      format,
      bytes,
      looksBlank: true,
      issue: `图片文件过小 (${bytes} bytes) 或已损坏`,
    };
  }

  if (format === "unknown") {
    return {
      ref: displayRef,
      resolvedPath,
      exists: true,
      format,
      bytes,
      looksBlank: true,
      issue: "图片格式不受支持或文件头损坏",
    };
  }

  if (format === "png") {
    const png = analyzePng(buf);
    return {
      ref: displayRef,
      resolvedPath,
      exists: true,
      format,
      width: png.width,
      height: png.height,
      bytes,
      looksBlank: png.looksBlank,
      issue: png.issue,
    };
  }

  let width: number | undefined;
  let height: number | undefined;
  if (format === "jpeg") {
    const dim = parseJpegDimensions(buf);
    width = dim.width;
    height = dim.height;
  } else if (format === "gif" && buf.length >= 10) {
    width = buf.readUInt16LE(6);
    height = buf.readUInt16LE(8);
  } else if (format === "webp") {
    const dim = parseWebpDimensions(buf);
    width = dim.width;
    height = dim.height;
  }

  if (!width || !height || width < 40 || height < 24) {
    return {
      ref: displayRef,
      resolvedPath,
      exists: true,
      format,
      width,
      height,
      bytes,
      looksBlank: true,
      issue: "图片疑似纯色白屏/黑屏或无效空图",
    };
  }

  return {
    ref: displayRef,
    resolvedPath,
    exists: true,
    format,
    width,
    height,
    bytes,
    looksBlank: false,
  };
}

/**
 * Locates an installed headless Chromium/Edge binary on Windows (or macOS/Linux).
 */
export function findHeadlessBrowser(): string | null {
  const candidates: string[] = [];
  const envBin = process.env.AGENTDESK_BROWSER?.trim();
  if (envBin) candidates.push(envBin);

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || "";
    candidates.push(
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      ...(localAppData ? [path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe")] : []),
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      ...(localAppData ? [path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe")] : []),
      "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe"
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium"
    );
  } else {
    candidates.push(
      "/usr/bin/microsoft-edge",
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser"
    );
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export interface CaptureWebScreenshotOptions {
  target: string;
  outPath: string;
  width?: number;
  height?: number;
  waitMs?: number;
  timeoutMs?: number;
}

export interface CaptureWebScreenshotResult {
  ok: boolean;
  outPath: string;
  image?: DeliverableImageCheck;
  error?: string;
}

/**
 * Captures a real screenshot of an HTTP(S) URL or local HTML file using headless Edge/Chrome
 * with an isolated temporary user-data-dir so existing browser sessions are never touched.
 */
export async function captureWebScreenshot(opts: CaptureWebScreenshotOptions): Promise<CaptureWebScreenshotResult> {
  const absOut = path.resolve(opts.outPath);
  const browser = findHeadlessBrowser();
  if (!browser) {
    return {
      ok: false,
      outPath: absOut,
      error: "未找到可用的 Microsoft Edge / Chrome 无头浏览器（可设置 AGENTDESK_BROWSER 环境变量）",
    };
  }

  const rawTarget = opts.target.trim();
  if (!rawTarget) {
    return { ok: false, outPath: absOut, error: "target 不能为空" };
  }

  let targetUrl: string;
  if (/^(?:https?|file|data):/i.test(rawTarget)) {
    targetUrl = rawTarget;
  } else {
    const absTarget = path.resolve(rawTarget);
    if (!fs.existsSync(absTarget)) {
      return { ok: false, outPath: absOut, error: `本地目标文件不存在: ${absTarget}` };
    }
    targetUrl = pathToFileURL(absTarget).href;
  }

  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  try {
    if (fs.existsSync(absOut)) fs.unlinkSync(absOut);
  } catch {
    /* ignore */
  }

  const w = Math.max(320, Math.min(3840, Math.round(opts.width ?? 1280)));
  const h = Math.max(240, Math.min(2400, Math.round(opts.height ?? 820)));
  const waitMs = Math.max(0, Math.min(30_000, Math.round(opts.waitMs ?? 800)));
  const timeoutMs = Math.max(5_000, Math.min(120_000, Math.round(opts.timeoutMs ?? 30_000)));

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentdesk-browser-"));
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--hide-scrollbars",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--force-device-scale-factor=1",
    `--user-data-dir=${userDataDir}`,
    `--window-size=${w},${h}`,
    `--virtual-time-budget=${waitMs}`,
    `--screenshot=${absOut}`,
    targetUrl,
  ];

  try {
    const runRes = await new Promise<{ ok: boolean; stderr: string; errorMsg?: string }>((resolve) => {
      execFile(
        browser,
        args,
        { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
        (err, _stdout, stderr) => {
          resolve({
            ok: !err,
            stderr: String(stderr ?? ""),
            errorMsg: err ? err.message : undefined,
          });
        }
      );
    });

    const image = inspectImageFile(absOut);
    if (!image.exists) {
      return {
        ok: false,
        outPath: absOut,
        image,
        error: `无头浏览器未生成截图: ${runRes.errorMsg || runRes.stderr.trim().slice(0, 300) || "未知错误"}`,
      };
    }
    if (image.issue || image.looksBlank) {
      return {
        ok: false,
        outPath: absOut,
        image,
        error: image.issue || "截图校验未通过",
      };
    }

    return { ok: true, outPath: absOut, image };
  } finally {
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      /* ignore locked temp profile files on Windows */
    }
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function stripAnsi(text: string): string {
  // Strip ANSI CSI and OSC escape sequences for clean terminal evidence rendering
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
}

function truncateLinesForTerminal(text: string, maxLines = 42): { content: string; visualLines: number } {
  const cleaned = stripAnsi(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = cleaned.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  let selected = lines;
  if (lines.length > maxLines) {
    const headCount = 10;
    const tailCount = maxLines - headCount - 1;
    const omitted = lines.length - headCount - tailCount;
    selected = [
      ...lines.slice(0, headCount),
      `... [已折叠中间 ${omitted} 行，共 ${lines.length} 行输出] ...`,
      ...lines.slice(-tailCount),
    ];
  }

  let visualLines = 0;
  for (const line of selected) {
    visualLines += Math.max(1, Math.ceil(Math.max(1, line.length) / 108));
  }
  return { content: selected.join("\n"), visualLines };
}

function renderTerminalEvidenceHtml(opts: {
  title: string;
  cwd: string;
  command: string;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  timestamp: string;
}): { html: string; estimatedHeight: number } {
  const outBlock = truncateLinesForTerminal(opts.stdout, 36);
  const errBlock = truncateLinesForTerminal(opts.stderr, 16);
  const hasOut = outBlock.content.trim().length > 0;
  const hasErr = errBlock.content.trim().length > 0;

  const totalVisualLines =
    Math.max(1, Math.ceil(opts.command.length / 95)) +
    (hasOut ? outBlock.visualLines + 1 : 0) +
    (hasErr ? errBlock.visualLines + 2 : 0) +
    (!hasOut && !hasErr ? 2 : 0);

  const estimatedHeight = Math.max(520, Math.min(1100, 250 + totalVisualLines * 22));
  const ok = opts.exitCode === 0;
  const durationSec = (opts.durationMs / 1000).toFixed(2);
  const badgeClass = ok ? "badge-ok" : "badge-err";
  const badgeText = `exit ${opts.exitCode} · ${durationSec}s`;

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    min-height: 100%;
    background: linear-gradient(135deg, #020617 0%, #0f172a 55%, #111827 100%);
    font-family: "Microsoft YaHei", "Segoe UI", system-ui, sans-serif;
    color: #e2e8f0;
    padding: 24px;
  }
  .window {
    width: 100%;
    min-height: calc(100vh - 48px);
    background: #0f172a;
    border: 1px solid #334155;
    border-radius: 12px;
    box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .titlebar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding: 12px 18px;
    background: #1e293b;
    border-bottom: 1px solid #334155;
  }
  .left {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
  }
  .dots { display: flex; gap: 7px; flex-shrink: 0; }
  .dot { width: 12px; height: 12px; border-radius: 50%; }
  .dot.r { background: #ef4444; }
  .dot.y { background: #f59e0b; }
  .dot.g { background: #10b981; }
  .title-wrap { min-width: 0; }
  .title {
    font-size: 14px;
    font-weight: 600;
    color: #f8fafc;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .cwd {
    font-family: "Cascadia Mono", Consolas, "Courier New", monospace;
    font-size: 11px;
    color: #94a3b8;
    margin-top: 2px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .badge {
    flex-shrink: 0;
    font-family: "Cascadia Mono", Consolas, monospace;
    font-size: 12px;
    font-weight: 600;
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid transparent;
  }
  .badge-ok {
    background: rgba(16, 185, 129, 0.16);
    color: #34d399;
    border-color: rgba(16, 185, 129, 0.45);
  }
  .badge-err {
    background: rgba(239, 68, 68, 0.16);
    color: #f87171;
    border-color: rgba(239, 68, 68, 0.45);
  }
  .body {
    flex: 1;
    padding: 18px 22px;
    font-family: "Cascadia Mono", Consolas, "Microsoft YaHei", monospace;
    font-size: 13.5px;
    line-height: 1.55;
  }
  .cmd-line {
    display: flex;
    gap: 10px;
    padding: 10px 14px;
    margin-bottom: 14px;
    background: rgba(30, 41, 59, 0.72);
    border-left: 3px solid #38bdf8;
    border-radius: 6px;
    word-break: break-all;
  }
  .prompt { color: #38bdf8; font-weight: 700; user-select: none; }
  .cmd { color: #f8fafc; font-weight: 600; }
  .section-label {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    margin: 10px 0 6px;
  }
  .section-label.err { color: #fca5a5; }
  pre {
    white-space: pre-wrap;
    word-break: break-word;
    color: #e2e8f0;
    font-family: inherit;
    font-size: 13px;
    line-height: 1.5;
  }
  pre.stderr {
    color: #fecaca;
    background: rgba(127, 29, 29, 0.25);
    border: 1px solid rgba(248, 113, 113, 0.35);
    border-radius: 6px;
    padding: 10px 12px;
  }
  .empty { color: #64748b; font-style: italic; }
  .footer {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 10px 18px;
    background: #0b1222;
    border-top: 1px solid #1e293b;
    font-size: 11px;
    color: #64748b;
    font-family: "Cascadia Mono", Consolas, "Microsoft YaHei", monospace;
  }
</style>
</head>
<body>
  <div class="window">
    <div class="titlebar">
      <div class="left">
        <div class="dots"><span class="dot r"></span><span class="dot y"></span><span class="dot g"></span></div>
        <div class="title-wrap">
          <div class="title">${escapeHtml(opts.title)}</div>
          <div class="cwd">${escapeHtml(opts.cwd)}</div>
        </div>
      </div>
      <div class="badge ${badgeClass}">${escapeHtml(badgeText)}</div>
    </div>
    <div class="body">
      <div class="cmd-line"><span class="prompt">$</span><span class="cmd">${escapeHtml(opts.command)}</span></div>
      ${hasOut ? `<pre>${escapeHtml(outBlock.content)}</pre>` : ""}
      ${hasErr ? `<div class="section-label err">stderr</div><pre class="stderr">${escapeHtml(errBlock.content)}</pre>` : ""}
      ${!hasOut && !hasErr ? `<div class="empty">(命令无标准输出)</div>` : ""}
    </div>
    <div class="footer">
      <span>AgentDesk Real Execution Evidence</span>
      <span>${escapeHtml(opts.timestamp)}</span>
    </div>
  </div>
</body>
</html>`;

  return { html, estimatedHeight };
}

export interface CaptureCommandScreenshotOptions {
  cwd: string;
  command: string;
  outPath: string;
  title?: string;
  timeoutMs?: number;
}

export interface CaptureCommandScreenshotResult {
  ok: boolean;
  outPath: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  image?: DeliverableImageCheck;
  error?: string;
}

/**
 * Executes a real command in `cwd`, renders its authentic terminal output into a crisp dark-mode
 * terminal card, and captures it as a PNG screenshot via headless Edge/Chrome.
 */
export async function captureCommandScreenshot(
  opts: CaptureCommandScreenshotOptions
): Promise<CaptureCommandScreenshotResult> {
  const absOut = path.resolve(opts.outPath);
  const absCwd = path.resolve(opts.cwd);
  const res = await runShellCommand(absCwd, opts.command, opts.timeoutMs ?? 60_000);

  const timestamp = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";
  const { html, estimatedHeight } = renderTerminalEvidenceHtml({
    title: opts.title?.trim() || "Terminal Execution Evidence",
    cwd: absCwd,
    command: opts.command,
    exitCode: res.exitCode,
    durationMs: res.durationMs,
    stdout: res.stdout,
    stderr: res.stderr,
    timestamp,
  });

  const tmpHtml = path.join(os.tmpdir(), `agentdesk-cmd-${crypto.randomBytes(6).toString("hex")}.html`);
  try {
    fs.writeFileSync(tmpHtml, html, "utf8");
    const shot = await captureWebScreenshot({
      target: tmpHtml,
      outPath: absOut,
      width: 1200,
      height: estimatedHeight,
      waitMs: 300,
      timeoutMs: 30_000,
    });
    return {
      ok: shot.ok,
      outPath: shot.outPath,
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: res.durationMs,
      image: shot.image,
      error: shot.error,
    };
  } finally {
    try {
      fs.rmSync(tmpHtml, { force: true });
    } catch {
      /* ignore */
    }
  }
}

// ============================================================================
// Pure-Node OOXML (.docx) Compiler + 0-Quota Deliverable Verification
// ============================================================================

function xmlEscape(text: string): string {
  // Strip invalid XML 1.0 control characters before escaping
  const clean = text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
  return clean
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildInlineRunsXml(text: string, baseBold = false): string {
  // Parse **bold**, `inline code`, and *italic* segments cleanly
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\n]+\*)/g;
  const parts: string[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  const pushRun = (content: string, style: { bold?: boolean; italic?: boolean; code?: boolean } = {}) => {
    if (!content) return;
    const rPr: string[] = [];
    if (style.bold || baseBold) rPr.push("<w:b/>");
    if (style.italic) rPr.push("<w:i/>");
    if (style.code) {
      rPr.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Microsoft YaHei"/>');
      rPr.push('<w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>');
      rPr.push('<w:color w:val="0F172A"/>');
      rPr.push('<w:sz w:val="19"/>');
    }
    const rPrXml = rPr.length > 0 ? `<w:rPr>${rPr.join("")}</w:rPr>` : "";
    parts.push(`<w:r>${rPrXml}<w:t xml:space="preserve">${xmlEscape(content)}</w:t></w:r>`);
  };

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      pushRun(text.slice(lastIndex, match.index));
    }
    const tok = match[0];
    if (tok.startsWith("**") && tok.endsWith("**")) {
      pushRun(tok.slice(2, -2), { bold: true });
    } else if (tok.startsWith("`") && tok.endsWith("`")) {
      pushRun(tok.slice(1, -1), { code: true });
    } else if (tok.startsWith("*") && tok.endsWith("*")) {
      pushRun(tok.slice(1, -1), { italic: true });
    }
    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < text.length) {
    pushRun(text.slice(lastIndex));
  }

  if (parts.length === 0) {
    return '<w:r><w:t xml:space="preserve"></w:t></w:r>';
  }
  return parts.join("");
}

function buildParagraphXml(text: string, opts: { style?: string; indentLeft?: number; align?: string; bold?: boolean } = {}): string {
  const pPr: string[] = [];
  if (opts.style) pPr.push(`<w:pStyle w:val="${xmlEscape(opts.style)}"/>`);
  if (opts.align) pPr.push(`<w:jc w:val="${opts.align}"/>`);
  if (opts.indentLeft) pPr.push(`<w:ind w:left="${opts.indentLeft}"/>`);
  const pPrXml = pPr.length > 0 ? `<w:pPr>${pPr.join("")}</w:pPr>` : "";
  return `<w:p>${pPrXml}${buildInlineRunsXml(text, Boolean(opts.bold))}</w:p>`;
}

function buildCodeBlockXml(lines: string[], lang?: string): string {
  const allLines = lang ? [`// ${lang}`, ...lines] : lines;
  const runs: string[] = [];
  for (let i = 0; i < allLines.length; i++) {
    if (i > 0) runs.push("<w:r><w:br/></w:r>");
    runs.push(`<w:r><w:t xml:space="preserve">${xmlEscape(allLines[i])}</w:t></w:r>`);
  }
  if (runs.length === 0) {
    runs.push('<w:r><w:t xml:space="preserve"> </w:t></w:r>');
  }
  return `<w:p><w:pPr><w:pStyle w:val="CodeBlock"/></w:pPr>${runs.join("")}</w:p>`;
}

function parseTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") && !trimmed.includes("-")) return false;
  const cells = parseTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c.trim()));
}

function buildTableXml(headerCells: string[], bodyRows: string[][]): string {
  const colCount = Math.max(headerCells.length, ...bodyRows.map((r) => r.length), 1);
  const totalWidth = 9000;
  const colWidth = Math.max(800, Math.floor(totalWidth / colCount));

  const gridCols = Array.from({ length: colCount }, () => `<w:gridCol w:w="${colWidth}"/>`).join("");

  const renderRow = (cells: string[], isHeader: boolean, rowIdx: number): string => {
    const fill = isHeader ? "E2E8F0" : rowIdx % 2 === 1 ? "F8FAFC" : "FFFFFF";
    const tcs: string[] = [];
    for (let c = 0; c < colCount; c++) {
      const val = cells[c] ?? "";
      tcs.push(
        `<w:tc>` +
          `<w:tcPr>` +
          `<w:tcW w:w="${colWidth}" w:type="dxa"/>` +
          `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` +
          `<w:tcMar><w:top w:w="90" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/><w:left w:w="120" w:type="dxa"/><w:right w:w="120" w:type="dxa"/></w:tcMar>` +
          `</w:tcPr>` +
          `<w:p><w:pPr><w:spacing w:before="20" w:after="20"/></w:pPr>${buildInlineRunsXml(val, isHeader)}</w:p>` +
          `</w:tc>`
      );
    }
    const trPr = isHeader ? "<w:trPr><w:tblHeader/></w:trPr>" : "";
    return `<w:tr>${trPr}${tcs.join("")}</w:tr>`;
  };

  const rowsXml = [
    renderRow(headerCells, true, 0),
    ...bodyRows.map((r, i) => renderRow(r, false, i)),
  ].join("");

  return (
    `<w:tbl>` +
    `<w:tblPr>` +
    `<w:tblW w:w="${totalWidth}" w:type="dxa"/>` +
    `<w:tblBorders>` +
    `<w:top w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/>` +
    `<w:left w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/>` +
    `<w:bottom w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/>` +
    `<w:right w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/>` +
    `<w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>` +
    `<w:insideV w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>` +
    `</w:tblBorders>` +
    `<w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/>` +
    `</w:tblPr>` +
    `<w:tblGrid>${gridCols}</w:tblGrid>` +
    rowsXml +
    `</w:tbl>` +
    `<w:p><w:pPr><w:spacing w:before="0" w:after="80"/></w:pPr></w:p>`
  );
}

function computeImageEmu(widthPx?: number, heightPx?: number): { cx: number; cy: number } {
  const pw = widthPx && widthPx > 0 ? widthPx : 1200;
  const ph = heightPx && heightPx > 0 ? heightPx : 750;
  const natCx = pw * EMU_PER_PX_96DPI;
  const natCy = ph * EMU_PER_PX_96DPI;
  const scale = Math.min(1, MAX_DOCX_IMAGE_WIDTH_EMU / natCx, MAX_DOCX_IMAGE_HEIGHT_EMU / natCy);
  const cx = Math.max(91_440, Math.round(natCx * scale));
  const cy = Math.max(91_440, Math.round(natCy * scale));
  return { cx, cy };
}

function buildImageDrawingParagraphXml(opts: {
  rId: string;
  docPrId: number;
  name: string;
  descr: string;
  cx: number;
  cy: number;
}): string {
  const safeName = xmlEscape(opts.name);
  const safeDescr = xmlEscape(opts.descr);
  return (
    `<w:p>` +
    `<w:pPr><w:jc w:val="center"/><w:spacing w:before="140" w:after="60"/></w:pPr>` +
    `<w:r>` +
    `<w:drawing>` +
    `<wp:inline distT="0" distB="0" distL="0" distR="0">` +
    `<wp:extent cx="${opts.cx}" cy="${opts.cy}"/>` +
    `<wp:effectExtent l="0" t="0" r="0" b="0"/>` +
    `<wp:docPr id="${opts.docPrId}" name="${safeName}" descr="${safeDescr}"/>` +
    `<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>` +
    `<a:graphic>` +
    `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:pic>` +
    `<pic:nvPicPr>` +
    `<pic:cNvPr id="${opts.docPrId}" name="${safeName}"/>` +
    `<pic:cNvPicPr/>` +
    `</pic:nvPicPr>` +
    `<pic:blipFill>` +
    `<a:blip r:embed="${opts.rId}"/>` +
    `<a:stretch><a:fillRect/></a:stretch>` +
    `</pic:blipFill>` +
    `<pic:spPr>` +
    `<a:xfrm><a:off x="0" y="0"/><a:ext cx="${opts.cx}" cy="${opts.cy}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>` +
    `</pic:spPr>` +
    `</pic:pic>` +
    `</a:graphicData>` +
    `</a:graphic>` +
    `</wp:inline>` +
    `</w:drawing>` +
    `</w:r>` +
    `</w:p>`
  );
}

function buildStylesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Microsoft YaHei" w:hAnsi="Microsoft YaHei" w:eastAsia="Microsoft YaHei" w:cs="Microsoft YaHei"/>
        <w:color w:val="1E293B"/>
        <w:sz w:val="21"/>
        <w:szCs w:val="21"/>
      </w:rPr>
    </w:rPrDefault>
    <w:pPrDefault>
      <w:pPr>
        <w:spacing w:before="0" w:after="100" w:line="312" w:lineRule="auto"/>
      </w:pPr>
    </w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:qFormat/>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Title">
    <w:name w:val="Title"/>
    <w:basedOn w:val="Normal"/>
    <w:qFormat/>
    <w:pPr>
      <w:spacing w:before="80" w:after="120"/>
      <w:pBdr><w:bottom w:val="single" w:sz="12" w:space="6" w:color="3B82F6"/></w:pBdr>
    </w:pPr>
    <w:rPr>
      <w:b/>
      <w:color w:val="0F172A"/>
      <w:sz w:val="40"/>
      <w:szCs w:val="40"/>
    </w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Subtitle">
    <w:name w:val="Subtitle"/>
    <w:basedOn w:val="Normal"/>
    <w:qFormat/>
    <w:pPr><w:spacing w:before="0" w:after="200"/></w:pPr>
    <w:rPr>
      <w:color w:val="475569"/>
      <w:sz w:val="22"/>
      <w:szCs w:val="22"/>
    </w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:basedOn w:val="Normal"/>
    <w:next w:val="Normal"/>
    <w:qFormat/>
    <w:pPr>
      <w:keepNext/>
      <w:spacing w:before="280" w:after="120"/>
      <w:outlineLvl w:val="0"/>
    </w:pPr>
    <w:rPr>
      <w:b/>
      <w:color w:val="0F172A"/>
      <w:sz w:val="32"/>
      <w:szCs w:val="32"/>
    </w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:basedOn w:val="Normal"/>
    <w:next w:val="Normal"/>
    <w:qFormat/>
    <w:pPr>
      <w:keepNext/>
      <w:spacing w:before="220" w:after="100"/>
      <w:outlineLvl w:val="1"/>
    </w:pPr>
    <w:rPr>
      <w:b/>
      <w:color w:val="1E293B"/>
      <w:sz w:val="27"/>
      <w:szCs w:val="27"/>
    </w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/>
    <w:basedOn w:val="Normal"/>
    <w:next w:val="Normal"/>
    <w:qFormat/>
    <w:pPr>
      <w:keepNext/>
      <w:spacing w:before="160" w:after="80"/>
      <w:outlineLvl w:val="2"/>
    </w:pPr>
    <w:rPr>
      <w:b/>
      <w:color w:val="334155"/>
      <w:sz w:val="23"/>
      <w:szCs w:val="23"/>
    </w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="CodeBlock">
    <w:name w:val="Code Block"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:spacing w:before="100" w:after="120" w:line="260" w:lineRule="auto"/>
      <w:ind w:left="140" w:right="140"/>
      <w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>
      <w:pBdr>
        <w:top w:val="single" w:sz="4" w:space="6" w:color="CBD5E1"/>
        <w:left w:val="single" w:sz="12" w:space="8" w:color="64748B"/>
        <w:bottom w:val="single" w:sz="4" w:space="6" w:color="CBD5E1"/>
        <w:right w:val="single" w:sz="4" w:space="6" w:color="CBD5E1"/>
      </w:pBdr>
    </w:pPr>
    <w:rPr>
      <w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Microsoft YaHei" w:cs="Consolas"/>
      <w:color w:val="0F172A"/>
      <w:sz w:val="18"/>
      <w:szCs w:val="18"/>
    </w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Caption">
    <w:name w:val="Caption"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:jc w:val="center"/>
      <w:spacing w:before="40" w:after="160"/>
    </w:pPr>
    <w:rPr>
      <w:i/>
      <w:color w:val="475569"/>
      <w:sz w:val="19"/>
      <w:szCs w:val="19"/>
    </w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Quote">
    <w:name w:val="Quote"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:ind w:left="220" w:right="140"/>
      <w:spacing w:before="80" w:after="100"/>
      <w:shd w:val="clear" w:color="auto" w:fill="F8FAFC"/>
      <w:pBdr>
        <w:left w:val="single" w:sz="16" w:space="8" w:color="3B82F6"/>
      </w:pBdr>
    </w:pPr>
    <w:rPr>
      <w:color w:val="334155"/>
      <w:sz w:val="20"/>
    </w:rPr>
  </w:style>
</w:styles>`;
}

function buildContentTypesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="jpg" ContentType="image/jpeg"/>
  <Default Extension="jpeg" ContentType="image/jpeg"/>
  <Default Extension="gif" ContentType="image/gif"/>
  <Default Extension="webp" ContentType="image/webp"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`;
}

function buildRootRelsXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;
}

function buildDocumentRelsXml(imageRels: Array<{ rId: string; target: string }>): string {
  const relLines = [
    ...imageRels.map(
      (r) =>
        `  <Relationship Id="${r.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${xmlEscape(r.target)}"/>`
    ),
    `  <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
  ];
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${relLines.join("\n")}
</Relationships>`;
}

function cleanMarkdownImageTarget(rawSrc: string): string {
  let s = rawSrc.trim();
  // Strip optional markdown image title: path "title" or path 'title'
  s = s.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "").trim();
  if (s.startsWith("<") && s.endsWith(">")) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function resolveLocalImagePath(rawSrc: string, baseDir: string): string | null {
  const cleaned = cleanMarkdownImageTarget(rawSrc);
  if (!cleaned || /^(?:https?|data):/i.test(cleaned)) return null;
  let candidate = cleaned;
  try {
    const decoded = decodeURIComponent(cleaned);
    if (!fs.existsSync(path.resolve(baseDir, candidate)) && fs.existsSync(path.resolve(baseDir, decoded))) {
      candidate = decoded;
    }
  } catch {
    /* keep raw */
  }
  return path.isAbsolute(candidate) ? path.normalize(candidate) : path.resolve(baseDir, candidate);
}

function formatToExtension(format: "png" | "jpeg" | "webp" | "gif"): string {
  return format === "jpeg" ? "jpg" : format;
}

export interface BuildDocxOptions {
  markdownPath?: string;
  markdown?: string;
  baseDir?: string;
  outPath: string;
  title?: string;
  subtitle?: string;
}

export interface BuildDocxResult {
  ok: boolean;
  outPath: string;
  embeddedImages: string[];
  missingImages: string[];
  check: DeliverableCheckResult;
}

/**
 * Compiles Markdown (headings, bold/code/italic inline runs, lists, fenced code blocks,
 * pipe tables, and embedded local images with aspect-ratio-preserving EMU sizing and captions)
 * into a 100% standards-compliant OOXML Word `.docx` document using zero external dependencies.
 */
export function buildDocxFromMarkdown(opts: BuildDocxOptions): BuildDocxResult {
  const absOut = path.resolve(opts.outPath);
  const absMdPath = opts.markdownPath ? path.resolve(opts.markdownPath) : undefined;
  const markdown =
    typeof opts.markdown === "string"
      ? opts.markdown
      : absMdPath && fs.existsSync(absMdPath)
        ? fs.readFileSync(absMdPath, "utf8")
        : "";
  const baseDir = opts.baseDir
    ? path.resolve(opts.baseDir)
    : absMdPath
      ? path.dirname(absMdPath)
      : process.cwd();

  const bodyParts: string[] = [];
  const embeddedImages: string[] = [];
  const missingImages: string[] = [];
  const imageRels: Array<{ rId: string; target: string }> = [];
  const mediaEntries: ZipEntryInput[] = [];
  let imageCounter = 0;

  if (opts.title?.trim()) {
    bodyParts.push(buildParagraphXml(opts.title.trim(), { style: "Title" }));
  }
  if (opts.subtitle?.trim()) {
    bodyParts.push(buildParagraphXml(opts.subtitle.trim(), { style: "Subtitle" }));
  }

  const embedImage = (altText: string, rawSrc: string): void => {
    const cleaned = cleanMarkdownImageTarget(rawSrc);
    if (/^(?:https?|data):/i.test(cleaned)) {
      bodyParts.push(buildParagraphXml(`[外部图片链接: ${altText || cleaned}]`, { style: "Caption" }));
      return;
    }
    const resolved = resolveLocalImagePath(cleaned, baseDir);
    if (!resolved) {
      missingImages.push(cleaned);
      bodyParts.push(buildParagraphXml(`[缺失图片: ${cleaned}]`, { style: "Caption" }));
      return;
    }

    const imgCheck = inspectImageFile(resolved, cleaned);
    if (!imgCheck.exists || !imgCheck.format || imgCheck.format === "unknown") {
      missingImages.push(cleaned);
      bodyParts.push(buildParagraphXml(`[缺失或无效图片: ${cleaned}]`, { style: "Caption" }));
      return;
    }

    const bytes = fs.readFileSync(resolved);
    imageCounter += 1;
    const ext = formatToExtension(imgCheck.format);
    const mediaRelTarget = `media/image${imageCounter}.${ext}`;
    const rId = `rId${imageCounter}`;
    const { cx, cy } = computeImageEmu(imgCheck.width, imgCheck.height);

    mediaEntries.push({
      name: `word/${mediaRelTarget}`,
      data: bytes,
      compress: false,
    });
    imageRels.push({ rId, target: mediaRelTarget });
    embeddedImages.push(resolved);

    bodyParts.push(
      buildImageDrawingParagraphXml({
        rId,
        docPrId: imageCounter,
        name: `image${imageCounter}.${ext}`,
        descr: altText || path.basename(resolved),
        cx,
        cy,
      })
    );
    const captionLabel = altText.trim() || path.basename(resolved);
    bodyParts.push(buildParagraphXml(`图 ${imageCounter}：${captionLabel}`, { style: "Caption" }));
  };

  const lines = markdown.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block ```
    const fenceMatch = /^```([^\s`]*)/.exec(trimmed);
    if (fenceMatch) {
      const lang = fenceMatch[1] || undefined;
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++; // consume closing ```
      bodyParts.push(buildCodeBlockXml(codeLines, lang));
      continue;
    }

    // Markdown pipe table (header + separator row)
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headerCells = parseTableRow(line);
      const bodyRows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i];
        if (!rowLine.trim() || !rowLine.includes("|")) break;
        bodyRows.push(parseTableRow(rowLine));
        i++;
      }
      bodyParts.push(buildTableXml(headerCells, bodyRows));
      continue;
    }

    // Headings # / ## / ### / ####
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2].replace(/\s+#+$/, "").trim();
      const style = level === 1 ? "Heading1" : level === 2 ? "Heading2" : "Heading3";
      bodyParts.push(buildParagraphXml(headingText, { style }));
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      bodyParts.push(
        `<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="4" w:color="CBD5E1"/></w:pBdr><w:spacing w:before="60" w:after="120"/></w:pPr></w:p>`
      );
      i++;
      continue;
    }

    // Standalone image line ![alt](src)
    const standaloneImgMatch = /^!\[([^\]]*)\]\(([^)\n]+)\)$/.exec(trimmed);
    if (standaloneImgMatch) {
      embedImage(standaloneImgMatch[1], standaloneImgMatch[2]);
      i++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      bodyParts.push(buildParagraphXml(quoteLines.join(" "), { style: "Quote" }));
      continue;
    }

    // Bullet list
    const bulletMatch = /^(\s*)[-*+]\s+(.+)$/.exec(line);
    if (bulletMatch) {
      const depth = Math.min(3, Math.floor(bulletMatch[1].length / 2));
      bodyParts.push(buildParagraphXml(`• ${bulletMatch[2].trim()}`, { indentLeft: 320 + depth * 280 }));
      i++;
      continue;
    }

    // Numbered list
    const numMatch = /^(\s*)(\d+[.)])\s+(.+)$/.exec(line);
    if (numMatch) {
      const depth = Math.min(3, Math.floor(numMatch[1].length / 2));
      bodyParts.push(
        buildParagraphXml(`${numMatch[2]} ${numMatch[3].trim()}`, { indentLeft: 320 + depth * 280 })
      );
      i++;
      continue;
    }

    // Normal paragraph (may contain inline images — split them out cleanly if present)
    const imgRe = /!\[([^\]]*)\]\(([^)\n]+)\)/g;
    if (imgRe.test(trimmed)) {
      imgRe.lastIndex = 0;
      let cursor = 0;
      let m: RegExpExecArray | null;
      while ((m = imgRe.exec(trimmed)) !== null) {
        const before = trimmed.slice(cursor, m.index).trim();
        if (before) bodyParts.push(buildParagraphXml(before));
        embedImage(m[1], m[2]);
        cursor = imgRe.lastIndex;
      }
      const after = trimmed.slice(cursor).trim();
      if (after) bodyParts.push(buildParagraphXml(after));
      i++;
      continue;
    }

    bodyParts.push(buildParagraphXml(trimmed));
    i++;
  }

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document
  xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>
    ${bodyParts.join("\n    ")}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  const zipEntries: ZipEntryInput[] = [
    { name: "[Content_Types].xml", data: buildContentTypesXml() },
    { name: "_rels/.rels", data: buildRootRelsXml() },
    { name: "word/styles.xml", data: buildStylesXml() },
    { name: "word/_rels/document.xml.rels", data: buildDocumentRelsXml(imageRels) },
    { name: "word/document.xml", data: documentXml },
    ...mediaEntries,
  ];

  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, createZipBuffer(zipEntries));

  const check = verifyDeliverable({
    markdownPath: absMdPath,
    markdown,
    baseDir,
    docxPath: absOut,
  });

  return {
    ok: check.ok,
    outPath: absOut,
    embeddedImages,
    missingImages,
    check,
  };
}

export interface VerifyDeliverableOptions {
  markdownPath?: string;
  markdown?: string;
  baseDir?: string;
  docxPath?: string;
}

function stripFencedCodeBlocks(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out.push(line);
  }
  return out.join("\n");
}

/**
 * 0-Quota Hard Deliverable Quality Gate:
 * - Blocks forbidden placeholder patterns (e.g. "[此处请自行插入截图]", "TODO: screenshot", "placeholder.png")
 * - Verifies every referenced local image exists, has valid header/dimensions, and is not a blank/solid-color screen
 * - Validates `.docx` ZIP integrity and embedded `word/media/` image count when `docxPath` is provided
 */
export function verifyDeliverable(opts: VerifyDeliverableOptions): DeliverableCheckResult {
  const sourcePath = opts.markdownPath ? path.resolve(opts.markdownPath) : "(inline)";
  const absDocx = opts.docxPath ? path.resolve(opts.docxPath) : null;
  const issues: string[] = [];

  let markdown = "";
  if (typeof opts.markdown === "string") {
    markdown = opts.markdown;
  } else if (opts.markdownPath) {
    if (!fs.existsSync(sourcePath)) {
      return {
        ok: false,
        sourcePath,
        docxPath: absDocx,
        docxValid: absDocx ? false : undefined,
        imageCount: 0,
        verifiedImageCount: 0,
        images: [],
        placeholderHits: [],
        issues: [`源 Markdown 文件不存在: ${sourcePath}`],
      };
    }
    markdown = fs.readFileSync(sourcePath, "utf8");
  }

  const baseDir = opts.baseDir
    ? path.resolve(opts.baseDir)
    : opts.markdownPath
      ? path.dirname(sourcePath)
      : process.cwd();

  // 1. Forbidden placeholder scan
  const hitSet = new Set<string>();
  for (const re of PLACEHOLDER_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(markdown)) !== null) {
      hitSet.add(m[0]);
    }
  }
  const placeholderHits = Array.from(hitSet);
  for (const hit of placeholderHits) {
    issues.push(`发现未替换的占位符文本: ${hit}`);
  }

  // 2. Local image reference inspection (skip fenced code blocks & remote URLs)
  const nonCodeMd = stripFencedCodeBlocks(markdown);
  const imgRe = /!\[([^\]]*)\]\(([^)\n]+)\)/g;
  const images: DeliverableImageCheck[] = [];
  let verifiedImageCount = 0;
  let m: RegExpExecArray | null;
  while ((m = imgRe.exec(nonCodeMd)) !== null) {
    const cleaned = cleanMarkdownImageTarget(m[2]);
    if (!cleaned || /^(?:https?|data):/i.test(cleaned)) continue;
    const resolved = resolveLocalImagePath(cleaned, baseDir);
    if (!resolved) continue;
    const imgCheck = inspectImageFile(resolved, cleaned);
    images.push(imgCheck);
    if (imgCheck.exists && !imgCheck.issue && !imgCheck.looksBlank) {
      verifiedImageCount += 1;
    } else {
      issues.push(`图片校验失败 (${cleaned}): ${imgCheck.issue || "图片无效或为空白图"}`);
    }
  }

  // 3. Optional .docx archive validation
  let docxValid: boolean | undefined;
  if (absDocx) {
    if (!fs.existsSync(absDocx)) {
      docxValid = false;
      issues.push(`生成的 Word 文档不存在: ${absDocx}`);
    } else {
      try {
        const reader = new ZipReader(fs.readFileSync(absDocx));
        const hasDocXml = reader.has("word/document.xml");
        const hasContentTypes = reader.has("[Content_Types].xml");
        const mediaCount = reader.listEntries().filter((e) => e.startsWith("word/media/")).length;

        if (!hasDocXml) issues.push("Word 文档缺少 word/document.xml");
        if (!hasContentTypes) issues.push("Word 文档缺少 [Content_Types].xml");
        if (mediaCount < verifiedImageCount) {
          issues.push(`Word 文档内嵌图片数量不足 (${mediaCount}/${verifiedImageCount})`);
        }
        docxValid = hasDocXml && hasContentTypes && mediaCount >= verifiedImageCount;
      } catch (err) {
        docxValid = false;
        issues.push(`Word 文档 ZIP 结构无效: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const allImagesValid = images.every((img) => img.exists && !img.issue && !img.looksBlank);
  const ok =
    placeholderHits.length === 0 &&
    allImagesValid &&
    (absDocx ? docxValid === true : true) &&
    issues.length === 0;

  return {
    ok,
    sourcePath,
    docxPath: absDocx,
    docxValid,
    imageCount: images.length,
    verifiedImageCount,
    images,
    placeholderHits,
    issues,
  };
}

/**
 * Compact 6-line Chinese CLI hint injected into work_chat workers so they can freely
 * compose local parsing, real command/web capture, Word compilation, and quality gating.
 */
export function AGENTDESK_TOOLS_HINT(hubDir: string): string {
  const tsxCli = path.join(hubDir, "node_modules", "tsx", "dist", "cli.mjs");
  const cli = path.join(hubDir, "bin", "agentdesk-tools.mjs");
  return [
    `[AgentDesk 本地通用工具箱] 在任意目录均可直接调用（无需 cd）：node "${tsxCli}" "${cli}" <子命令>`,
    `1. 解析文档转 Markdown：parse <filePath> [--max-chars 12000]（支持 pptx/docx/xlsx/pdf/文本）`,
    `2. 真实执行命令并截终端图：capture-cmd --cwd <dir> --out <png> --cmd "<command>" [--title "标题"]`,
    `3. 网页/本地 HTML 真实截图：capture-web --target <url或html> --out <png> [--width 1280] [--height 820]`,
    `4. 编译图文 Word(.docx)：build-docx --md <input.md> --out <output.docx> [--title "标题"] [--subtitle "副标题"]`,
    `5. 交付前硬校验（拦截占位符/缺图/纯色白屏）：verify-deliverable --md <input.md> [--docx <output.docx>]`,
  ].join("\n");
}
