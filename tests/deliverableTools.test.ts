import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  AGENTDESK_TOOLS_HINT,
  buildDocxFromMarkdown,
  captureCommandScreenshot,
  captureWebScreenshot,
  findHeadlessBrowser,
  inspectImageFile,
  verifyDeliverable,
} from "../server/deliverableTools.ts";
import { crc32, ZipReader } from "../server/zipUtil.ts";

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createTestPng(
  width: number,
  height: number,
  pixelFn: (x: number, y: number) => [number, number, number],
  filterMode: 0 | 1 | 2 = 0
): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 3;
  const raw = Buffer.alloc(height * (1 + stride));
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelFn(x, y);
      cur[x * 3] = r & 0xff;
      cur[x * 3 + 1] = g & 0xff;
      cur[x * 3 + 2] = b & 0xff;
    }
    const rowOff = y * (1 + stride);
    raw[rowOff] = filterMode;
    for (let i = 0; i < stride; i++) {
      if (filterMode === 0) {
        raw[rowOff + 1 + i] = cur[i];
      } else if (filterMode === 1) {
        const left = i >= 3 ? cur[i - 3] : 0;
        raw[rowOff + 1 + i] = (cur[i] - left) & 0xff;
      } else {
        raw[rowOff + 1 + i] = (cur[i] - prev[i]) & 0xff;
      }
    }
    prev.set(cur);
  }

  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, makePngChunk("IHDR", ihdr), makePngChunk("IDAT", idat), makePngChunk("IEND", Buffer.alloc(0))]);
}

test("inspectImageFile detects real dimensions, distinguishes solid-blank PNGs from rich patterned PNGs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-img-inspect-"));
  try {
    const whitePath = path.join(dir, "blank-white.png");
    const blackPath = path.join(dir, "blank-black.png");
    const richPath = path.join(dir, "rich-pattern.png");
    const tinyPath = path.join(dir, "tiny.png");

    fs.writeFileSync(whitePath, createTestPng(640, 400, () => [255, 255, 255], 0));
    fs.writeFileSync(blackPath, createTestPng(480, 320, () => [0, 0, 0], 1));
    fs.writeFileSync(
      richPath,
      createTestPng(
        640,
        400,
        (x, y) => [
          Math.floor((x / 640) * 255),
          Math.floor((y / 400) * 255),
          ((x ^ y) & 0xff),
        ],
        2
      )
    );
    fs.writeFileSync(tinyPath, createTestPng(20, 16, (x, y) => [x * 10, y * 10, 128], 0));

    const whiteCheck = inspectImageFile(whitePath);
    assert.equal(whiteCheck.exists, true);
    assert.equal(whiteCheck.format, "png");
    assert.equal(whiteCheck.width, 640);
    assert.equal(whiteCheck.height, 400);
    assert.equal(whiteCheck.looksBlank, true);
    assert.match(whiteCheck.issue || "", /纯色白屏/);

    const blackCheck = inspectImageFile(blackPath);
    assert.equal(blackCheck.exists, true);
    assert.equal(blackCheck.width, 480);
    assert.equal(blackCheck.height, 320);
    assert.equal(blackCheck.looksBlank, true);

    const richCheck = inspectImageFile(richPath);
    assert.equal(richCheck.exists, true);
    assert.equal(richCheck.format, "png");
    assert.equal(richCheck.width, 640);
    assert.equal(richCheck.height, 400);
    assert.equal(richCheck.looksBlank, false);
    assert.equal(richCheck.issue, undefined);

    const tinyCheck = inspectImageFile(tinyPath);
    assert.equal(tinyCheck.looksBlank, true);

    const missingCheck = inspectImageFile(path.join(dir, "does-not-exist.png"));
    assert.equal(missingCheck.exists, false);
    assert.ok(missingCheck.issue);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("captureCommandScreenshot, captureWebScreenshot, buildDocxFromMarkdown, and verifyDeliverable end-to-end", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-deliverable-e2e-"));
  const browser = findHeadlessBrowser();

  try {
    const cmdPng = path.join(dir, "evidence-cmd.png");
    const chartPng = path.join(dir, "evidence-chart.png");
    const chartHtml = path.join(dir, "chart.html");

    fs.writeFileSync(
      chartHtml,
      `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><style>
  body { margin: 0; padding: 32px; background: #0f172a; color: #f8fafc; font-family: "Microsoft YaHei", sans-serif; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 28px; }
  h1 { margin: 0 0 8px; font-size: 26px; color: #38bdf8; }
  p { margin: 0 0 24px; color: #94a3b8; }
  .bars { display: flex; align-items: flex-end; gap: 28px; height: 260px; padding-top: 20px; }
  .bar-wrap { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 10px; }
  .bar { width: 100%; border-radius: 8px 8px 0 0; }
</style></head>
<body>
  <div class="card">
    <h1>AgentDesk 实验吞吐率对比图表</h1>
    <p>本地无头 Edge 实时渲染验证图表 · 2026</p>
    <div class="bars">
      <div class="bar-wrap"><div class="bar" style="height:140px;background:#3b82f6;"></div><span>基线 62%</span></div>
      <div class="bar-wrap"><div class="bar" style="height:210px;background:#10b981;"></div><span>优化版 91%</span></div>
      <div class="bar-wrap"><div class="bar" style="height:245px;background:#f59e0b;"></div><span>并发版 98%</span></div>
    </div>
  </div>
</body>
</html>`,
      "utf8"
    );

    if (browser) {
      // 1. Real command execution + dark terminal screenshot via headless Edge/Chrome
      const cmdRes = await captureCommandScreenshot({
        cwd: dir,
        command: `node -e "console.log('AgentDesk Real Run OK: 42')"`,
        outPath: cmdPng,
        title: "实测命令行运行证据",
      });
      assert.equal(cmdRes.ok, true, `captureCommandScreenshot failed: ${cmdRes.error || ""}`);
      assert.equal(cmdRes.exitCode, 0);
      assert.match(cmdRes.stdout, /AgentDesk Real Run OK: 42/);
      assert.equal(cmdRes.image?.exists, true);
      assert.ok((cmdRes.image?.width ?? 0) >= 800, `expected width >= 800, got ${cmdRes.image?.width}`);
      assert.equal(cmdRes.image?.looksBlank, false);

      // 2. Real local HTML chart screenshot via headless Edge/Chrome
      const webRes = await captureWebScreenshot({
        target: chartHtml,
        outPath: chartPng,
        width: 1120,
        height: 680,
        waitMs: 400,
      });
      assert.equal(webRes.ok, true, `captureWebScreenshot failed: ${webRes.error || ""}`);
      assert.equal(webRes.image?.exists, true);
      assert.ok((webRes.image?.width ?? 0) >= 800, `expected width >= 800, got ${webRes.image?.width}`);
      assert.equal(webRes.image?.looksBlank, false);
    } else {
      t.diagnostic("Headless Edge/Chrome not found; falling back to synthetic rich PNGs for docx verification");
      fs.writeFileSync(cmdPng, createTestPng(960, 540, (x, y) => [20 + (x % 180), 40 + (y % 180), 160], 0));
      fs.writeFileSync(chartPng, createTestPng(960, 540, (x, y) => [200 - (x % 150), 80 + (y % 140), 90], 1));
    }

    // 3. Compile rich Chinese Markdown with headings, bold/code, table, code block, and 2 real PNGs -> .docx
    const mdPath = path.join(dir, "report.md");
    const docxPath = path.join(dir, "report.docx");
    const reportMd = [
      "# 实验交付总结报告",
      "",
      "本报告包含 **真实命令输出** 与 `AgentDesk` 实时图表截图，用于验证零配额交付链路。",
      "",
      "## 一、核心指标汇总",
      "",
      "| 指标名称 | 实测结果 | 验收状态 |",
      "| --- | --- | --- |",
      "| 命令行返回码 | `0` | **通过** |",
      "| 吞吐率提升 | 98% | **通过** |",
      "",
      "### 复现脚本",
      "",
      "```bash",
      `node -e "console.log('AgentDesk Real Run OK: 42')"`,
      "```",
      "",
      "## 二、实测截图证据",
      "",
      "- 下列截图均由本地工具链实时生成：",
      "",
      "![终端实测运行结果](evidence-cmd.png)",
      "",
      "![吞吐率可视化图表](evidence-chart.png)",
      "",
    ].join("\n");
    fs.writeFileSync(mdPath, reportMd, "utf8");

    const buildRes = buildDocxFromMarkdown({
      markdownPath: mdPath,
      outPath: docxPath,
      title: "AgentDesk 交付验收文档",
      subtitle: "零依赖 OOXML 编译与质量门禁测试",
    });

    assert.equal(buildRes.ok, true, `buildDocxFromMarkdown issues: ${buildRes.check.issues.join("; ")}`);
    assert.equal(buildRes.embeddedImages.length, 2);
    assert.equal(buildRes.missingImages.length, 0);
    assert.equal(buildRes.check.ok, true);
    assert.equal(buildRes.check.docxValid, true);
    assert.equal(buildRes.check.verifiedImageCount, 2);

    // Inspect .docx ZIP structure directly via ZipReader
    const reader = new ZipReader(fs.readFileSync(docxPath));
    assert.equal(reader.has("[Content_Types].xml"), true);
    assert.equal(reader.has("_rels/.rels"), true);
    assert.equal(reader.has("word/styles.xml"), true);
    assert.equal(reader.has("word/document.xml"), true);
    assert.equal(reader.has("word/_rels/document.xml.rels"), true);
    assert.equal(reader.has("word/media/image1.png"), true);
    assert.equal(reader.has("word/media/image2.png"), true);

    const docXml = reader.readText("word/document.xml") || "";
    assert.match(docXml, /实验交付总结报告/);
    assert.match(docXml, /<w:tbl>/);
    assert.match(docXml, /吞吐率提升/);
    assert.match(docXml, /<w:drawing>/);
    assert.match(docXml, /图 1：终端实测运行结果/);
    assert.match(docXml, /图 2：吞吐率可视化图表/);

    const relsXml = reader.readText("word/_rels/document.xml.rels") || "";
    assert.match(relsXml, /Id="rId1"[^>]+Target="media\/image1\.png"/);
    assert.match(relsXml, /Id="rId2"[^>]+Target="media\/image2\.png"/);

    // 4. verifyDeliverable passes on real report + .docx
    const passCheck = verifyDeliverable({ markdownPath: mdPath, docxPath });
    assert.equal(passCheck.ok, true);
    assert.equal(passCheck.placeholderHits.length, 0);
    assert.equal(passCheck.imageCount, 2);
    assert.equal(passCheck.verifiedImageCount, 2);
    assert.equal(passCheck.docxValid, true);

    // 5. verifyDeliverable FAILS on forbidden placeholder text
    const placeholderCheck = verifyDeliverable({
      markdown: "# 报告\n\n[此处请自行插入实验截图]\n\n![真实图](evidence-cmd.png)\n",
      baseDir: dir,
    });
    assert.equal(placeholderCheck.ok, false);
    assert.ok(placeholderCheck.placeholderHits.length >= 1);
    assert.match(placeholderCheck.placeholderHits[0], /此处请自行插入实验截图/);

    // 6. verifyDeliverable FAILS on missing image
    const missingImgCheck = verifyDeliverable({
      markdown: "# 报告\n\n![缺失截图](missing-evidence.png)\n",
      baseDir: dir,
    });
    assert.equal(missingImgCheck.ok, false);
    assert.equal(missingImgCheck.imageCount, 1);
    assert.equal(missingImgCheck.verifiedImageCount, 0);
    assert.equal(missingImgCheck.images[0].exists, false);

    // 7. verifyDeliverable FAILS on solid-white blank screenshot
    const blankPng = path.join(dir, "blank-shot.png");
    fs.writeFileSync(blankPng, createTestPng(800, 500, () => [255, 255, 255], 0));
    const blankCheck = verifyDeliverable({
      markdown: "# 报告\n\n![白屏图](blank-shot.png)\n",
      baseDir: dir,
    });
    assert.equal(blankCheck.ok, false);
    assert.equal(blankCheck.images[0].looksBlank, true);
    assert.equal(blankCheck.verifiedImageCount, 0);

    // 8. AGENTDESK_TOOLS_HINT mentions all 5 subcommands
    const hint = AGENTDESK_TOOLS_HINT("D:\\work\\openclaw-hub\\hub");
    assert.match(hint, /parse/);
    assert.match(hint, /capture-cmd/);
    assert.match(hint, /capture-web/);
    assert.match(hint, /build-docx/);
    assert.match(hint, /verify-deliverable/);

    // 9. CLI smoke check: bin/agentdesk-tools.mjs verify-deliverable
    const cliPath = path.resolve("bin", "agentdesk-tools.mjs");
    const cliOut = await new Promise<{ ok: boolean; stdout: string; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        ["--import", "tsx", cliPath, "verify-deliverable", "--md", mdPath, "--docx", docxPath],
        { cwd: process.cwd(), timeout: 15_000, windowsHide: true },
        (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") })
      );
    });
    assert.equal(cliOut.ok, true, `CLI verify-deliverable failed: ${cliOut.stderr}`);
    const cliJson = JSON.parse(cliOut.stdout) as { ok: boolean; verifiedImageCount: number };
    assert.equal(cliJson.ok, true);
    assert.equal(cliJson.verifiedImageCount, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
