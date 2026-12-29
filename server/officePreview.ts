import fs from "node:fs";
import path from "node:path";
import { decodeXmlEntities, parseLocalFile } from "./docParser.ts";
import type { OfficePreviewResult } from "./types.ts";
import { ZipReader } from "./zipUtil.ts";

export type { OfficePreviewResult } from "./types.ts";

const PREVIEW_MAX_CHARS = 120_000;
const MAX_DOCX_MEDIA_BYTES = 15 * 1024 * 1024; // 15 MB per embedded image
const MAX_DOCX_ARCHIVE_BYTES = 100 * 1024 * 1024; // 100 MB safety cap for reading zip in readDocxMediaEntry

const MEDIA_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

function sanitizeMediaName(mediaName: string): { safeName: string; mime: string } | null {
  if (typeof mediaName !== "string") return null;
  const trimmed = mediaName.trim();
  if (!trimmed || trimmed.length > 255) return null;
  if (trimmed.includes("\0") || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
    return null;
  }
  if (trimmed === "." || trimmed === "..") return null;
  if (
    path.basename(trimmed) !== trimmed ||
    path.posix.basename(trimmed) !== trimmed ||
    path.win32.basename(trimmed) !== trimmed
  ) {
    return null;
  }
  const ext = path.extname(trimmed).toLowerCase();
  const mime = MEDIA_MIME_BY_EXT[ext];
  if (!mime) return null;
  return { safeName: trimmed, mime };
}

function escapeMdCell(s: string): string {
  return s
    .replace(/\r?\n/g, " ")
    .replace(/\|/g, "\\|")
    .replace(/\s+/g, " ")
    .trim();
}

function formatMarkdownTable(rows: string[][]): string {
  if (rows.length === 0) return "";
  const colCount = rows.reduce((max, r) => Math.max(max, r.length), 0);
  if (colCount === 0) return "";

  const normalized = rows.map((row) => {
    const padded: string[] = [];
    for (let i = 0; i < colCount; i += 1) {
      padded.push(escapeMdCell(row[i] ?? ""));
    }
    return padded;
  });

  const header = `| ${normalized[0].join(" | ")} |`;
  const sep = `| ${new Array(colCount).fill("---").join(" | ")} |`;
  const body = normalized.slice(1).map((r) => `| ${r.join(" | ")} |`);
  return [header, sep, ...body].join("\n");
}

function findBalancedTagEnd(xml: string, openTagEnd: number, tagName: string): number {
  const re = new RegExp(`<(\\/?)${tagName}(?=[\\s/>])([^>]*)>`, "g");
  re.lastIndex = openTagEnd;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const isClosing = m[1] === "/";
    const isSelfClosing = m[2].endsWith("/");
    if (isSelfClosing) continue;
    depth += isClosing ? -1 : 1;
    if (depth === 0) return m.index + m[0].length;
  }
  return xml.length;
}

function extractWordParagraphText(pXml: string): { text: string; headingLevel: number } {
  let headingLevel = 0;
  const styleMatch = /<w:pStyle\b[^>]*w:val="([^"]+)"/i.exec(pXml);
  if (styleMatch) {
    const val = styleMatch[1].trim();
    if (/^(?:heading\s*1|title|1|标题\s*1)$/i.test(val)) headingLevel = 1;
    else if (/^(?:heading\s*2|subtitle|2|标题\s*2)$/i.test(val)) headingLevel = 2;
    else if (/^(?:heading\s*3|3|标题\s*3)$/i.test(val)) headingLevel = 3;
    else if (/^(?:heading\s*[4-6]|[4-6]|标题\s*[4-6])$/i.test(val)) headingLevel = 4;
  }

  const parts: string[] = [];
  const tokenRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>|<w:cr\b[^>]*\/>/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(pXml)) !== null) {
    if (m[1] !== undefined) {
      parts.push(decodeXmlEntities(m[1]));
    } else if (m[0].startsWith("<w:tab")) {
      parts.push("\t");
    } else {
      parts.push("\n");
    }
  }
  const text = parts.join("").trim();
  return { text, headingLevel };
}

function extractEmbeddedRelIds(xmlFragment: string): string[] {
  const relIds: string[] = [];
  // DrawingML: <a:blip ... r:embed="rId1" .../>
  const blipRe = /<a:blip\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = blipRe.exec(xmlFragment)) !== null) {
    const embedM = /\br:embed=["']([^"']+)["']/i.exec(m[0]);
    if (embedM && embedM[1]) {
      relIds.push(embedM[1].trim());
    }
  }
  // Legacy VML: <v:imagedata ... r:id="rId2" .../>
  const vmlRe = /<v:imagedata\b[^>]*>/gi;
  while ((m = vmlRe.exec(xmlFragment)) !== null) {
    const idM = /\br:id=["']([^"']+)["']/i.exec(m[0]);
    if (idM && idM[1]) {
      relIds.push(idM[1].trim());
    }
  }
  return relIds;
}

function parseDocxImageRels(zip: ZipReader): Map<string, string> {
  const relToFileName = new Map<string, string>();
  const relsXml = zip.readText("word/_rels/document.xml.rels");
  if (!relsXml) return relToFileName;

  // Build lookup of actual valid word/media/<fileName> entries in zip
  const exactMediaNames = new Map<string, string>(); // lower -> actual entry basename
  for (const entry of zip.listEntries()) {
    const m = /^word\/media\/([^/]+)$/i.exec(entry);
    if (!m) continue;
    const checked = sanitizeMediaName(m[1]);
    if (checked) {
      exactMediaNames.set(checked.safeName.toLowerCase(), checked.safeName);
    }
  }

  const relRe = /<Relationship\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = relRe.exec(relsXml)) !== null) {
    const tag = m[0];
    if (/\bTargetMode=["']External["']/i.test(tag)) continue;
    const idM = /\bId=["']([^"']+)["']/i.exec(tag);
    const targetM = /\bTarget=["']([^"']+)["']/i.exec(tag);
    if (!idM || !targetM) continue;

    const rawTarget = decodeXmlEntities(targetM[1]).replace(/\\/g, "/").trim();
    if (!rawTarget || /^(?:https?|data|file):/i.test(rawTarget)) continue;

    const resolved = rawTarget.startsWith("/")
      ? path.posix.normalize(rawTarget).replace(/^\/+/, "")
      : path.posix.normalize(path.posix.join("word", rawTarget)).replace(/^\/+/, "");

    const mediaMatch = /^word\/media\/([^/]+)$/i.exec(resolved);
    if (!mediaMatch) continue;

    const checked = sanitizeMediaName(mediaMatch[1]);
    if (!checked) continue;

    const actualName = exactMediaNames.get(checked.safeName.toLowerCase());
    if (actualName) {
      relToFileName.set(idM[1].trim(), actualName);
    }
  }

  return relToFileName;
}

function listDocxValidMediaFiles(zip: ZipReader): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  for (const entry of zip.listEntries()) {
    const m = /^word\/media\/([^/]+)$/i.exec(entry);
    if (!m) continue;
    const checked = sanitizeMediaName(m[1]);
    if (!checked) continue;
    const key = checked.safeName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    files.push(checked.safeName);
  }
  return files;
}

function formatImageTag(artifactId: string, fileName: string): string {
  return `![图片](/api/artifacts/${encodeURIComponent(artifactId)}/media/${encodeURIComponent(fileName)})`;
}

function extractWordTableWithImages(
  tblXml: string,
  relToFileName: Map<string, string>
): { markdown: string; images: string[] } {
  const rows: string[][] = [];
  const images: string[] = [];
  const trRe = /<w:tr\b[^>]*>/g;
  let pos = 0;

  while (pos < tblXml.length) {
    trRe.lastIndex = pos;
    const trm = trRe.exec(tblXml);
    if (!trm) break;
    const trEnd = findBalancedTagEnd(tblXml, trm.index + trm[0].length, "w:tr");
    const trInner = tblXml.slice(trm.index + trm[0].length, trEnd);

    const cells: string[] = [];
    const tcRe = /<w:tc\b[^>]*>/g;
    let tcPos = 0;
    while (tcPos < trInner.length) {
      tcRe.lastIndex = tcPos;
      const tcm = tcRe.exec(trInner);
      if (!tcm) break;
      const tcEnd = findBalancedTagEnd(trInner, tcm.index + tcm[0].length, "w:tc");
      const tcInner = trInner.slice(tcm.index + tcm[0].length, tcEnd);

      const cellParagraphs: string[] = [];
      const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
      let pm: RegExpExecArray | null;
      while ((pm = pRe.exec(tcInner)) !== null) {
        const { text } = extractWordParagraphText(pm[1]);
        if (text) cellParagraphs.push(text);
        for (const rId of extractEmbeddedRelIds(pm[1])) {
          const mediaFile = relToFileName.get(rId);
          if (mediaFile) images.push(mediaFile);
        }
      }
      cells.push(cellParagraphs.join(" "));
      tcPos = tcEnd;
    }

    if (cells.length > 0 && cells.some((c) => c.trim().length > 0)) {
      rows.push(cells);
    }
    pos = trEnd;
  }

  return { markdown: formatMarkdownTable(rows), images };
}

function applyPreviewTruncation(raw: string, maxChars = PREVIEW_MAX_CHARS): { text: string; truncated: boolean } {
  if (raw.length <= maxChars) return { text: raw, truncated: false };
  const suffix = `\n\n...（预览内容已截断，原长 ${raw.length} 字）`;
  const cutAt = Math.max(0, maxChars - suffix.length);
  return { text: `${raw.slice(0, cutAt)}${suffix}`, truncated: true };
}

function buildDocxRichMarkdown(
  artifactId: string,
  filePath: string
): { markdown: string; mediaCount: number; truncated: boolean } | null {
  const buf = fs.readFileSync(filePath);
  const zip = new ZipReader(buf);
  const validMediaFiles = listDocxValidMediaFiles(zip);
  const relToFileName = parseDocxImageRels(zip);

  const docXml = zip.readText("word/document.xml") ?? "";
  const bodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/i.exec(docXml);
  const bodyXml = bodyMatch ? bodyMatch[1] : docXml;

  const blocks: string[] = [];
  const placedLower = new Set<string>();

  const blockStartRe = /<(w:p|w:tbl)(?=[\s/>])([^>]*)>/g;
  let pos = 0;
  while (pos < bodyXml.length) {
    blockStartRe.lastIndex = pos;
    const m = blockStartRe.exec(bodyXml);
    if (!m) break;
    const tag = m[1];
    const attrs = m[2];
    const openEnd = m.index + m[0].length;
    if (attrs.endsWith("/")) {
      pos = openEnd;
      continue;
    }
    const closeEnd = findBalancedTagEnd(bodyXml, openEnd, tag);
    const fullBlock = bodyXml.slice(m.index, closeEnd);

    if (tag === "w:tbl") {
      const { markdown, images } = extractWordTableWithImages(fullBlock, relToFileName);
      if (markdown) blocks.push(markdown);
      for (const fileName of images) {
        blocks.push(formatImageTag(artifactId, fileName));
        placedLower.add(fileName.toLowerCase());
      }
    } else {
      const { text, headingLevel } = extractWordParagraphText(fullBlock);
      if (text) {
        const prefix = headingLevel > 0 ? `${"#".repeat(headingLevel)} ` : "";
        blocks.push(`${prefix}${text}`);
      }
      const relIds = extractEmbeddedRelIds(fullBlock);
      for (const rId of relIds) {
        const fileName = relToFileName.get(rId);
        if (fileName) {
          blocks.push(formatImageTag(artifactId, fileName));
          placedLower.add(fileName.toLowerCase());
        }
      }
    }

    pos = closeEnd;
  }

  // Fallback gallery for any valid embedded media files that lacked inline anchors in document.xml
  const unplaced = validMediaFiles.filter((f) => !placedLower.has(f.toLowerCase()));
  if (unplaced.length > 0) {
    const galleryLines = ["## 文档内嵌图片", "", ...unplaced.map((f) => formatImageTag(artifactId, f))];
    blocks.push(galleryLines.join("\n"));
  }

  const combined = blocks.join("\n\n").trim();
  const { text, truncated } = applyPreviewTruncation(combined, PREVIEW_MAX_CHARS);
  return {
    markdown: text,
    mediaCount: validMediaFiles.length,
    truncated,
  };
}

export function buildOfficePreview(artifactId: string, filePath: string): OfficePreviewResult {
  const absPath = path.resolve(filePath);
  const name = path.basename(absPath);
  const ext = path.extname(name).toLowerCase();

  if (ext !== ".docx" && ext !== ".pptx" && ext !== ".xlsx") {
    throw new Error(`不支持的 Office 预览格式：${ext || name}（仅支持 .docx / .pptx / .xlsx）`);
  }

  const kind: "docx" | "pptx" | "xlsx" = ext === ".docx" ? "docx" : ext === ".pptx" ? "pptx" : "xlsx";
  const parsed = parseLocalFile(absPath, { maxChars: PREVIEW_MAX_CHARS });

  if (kind === "docx" && !parsed.warning) {
    try {
      const rich = buildDocxRichMarkdown(artifactId, absPath);
      if (rich) {
        return {
          kind: "docx",
          name: parsed.name,
          markdown: rich.markdown,
          mediaCount: rich.mediaCount,
          truncated: rich.truncated || parsed.truncated,
        };
      }
    } catch (err) {
      return {
        kind: "docx",
        name: parsed.name,
        markdown: parsed.text,
        mediaCount: 0,
        truncated: parsed.truncated,
        warning: err instanceof Error ? err.message : "DOCX 内嵌图片解析异常，已降级为纯文本预览",
      };
    }
  }

  return {
    kind,
    name: parsed.name,
    markdown: parsed.text,
    mediaCount: 0,
    truncated: parsed.truncated,
    ...(parsed.warning ? { warning: parsed.warning } : {}),
  };
}

export function readDocxMediaEntry(
  filePath: string,
  mediaName: string
): { buffer: Buffer; mime: string } | null {
  const checked = sanitizeMediaName(mediaName);
  if (!checked) return null;

  const absPath = path.resolve(filePath);
  if (path.extname(absPath).toLowerCase() !== ".docx") return null;

  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_DOCX_ARCHIVE_BYTES) return null;

  try {
    const zipBuf = fs.readFileSync(absPath);
    const zip = new ZipReader(zipBuf);
    const exactPath = `word/media/${checked.safeName}`;
    let entryPath: string | null = zip.has(exactPath) ? exactPath : null;

    if (!entryPath) {
      const targetLower = exactPath.toLowerCase();
      for (const candidate of zip.listEntries()) {
        if (candidate.toLowerCase() === targetLower) {
          entryPath = candidate;
          break;
        }
      }
    }
    if (!entryPath) return null;

    const buffer = zip.readEntry(entryPath, MAX_DOCX_MEDIA_BYTES);
    if (!buffer || buffer.length > MAX_DOCX_MEDIA_BYTES) return null;
    return { buffer, mime: checked.mime };
  } catch {
    return null;
  }
}
