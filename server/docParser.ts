import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { ParsedDocKind } from "./types.ts";
import { ZipReader } from "./zipUtil.ts";

const MAX_LOCAL_FILE_BYTES = 25 * 1024 * 1024; // 25 MB safety limit
const MAX_PDF_STREAM_OUT_BYTES = 4 * 1024 * 1024; // 4 MB per stream
const MAX_PDF_TOTAL_DECOMPRESSED_BYTES = 16 * 1024 * 1024; // 16 MB total

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg"]);

const TEXT_EXTS = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".txt",
  ".csv",
  ".tsv",
  ".json",
  ".jsonl",
  ".jsonc",
  ".yaml",
  ".yml",
  ".xml",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".js",
  ".ts",
  ".tsx",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".pyw",
  ".java",
  ".kt",
  ".kts",
  ".c",
  ".cpp",
  ".cc",
  ".cxx",
  ".h",
  ".hpp",
  ".cs",
  ".go",
  ".rs",
  ".rb",
  ".php",
  ".swift",
  ".r",
  ".rmd",
  ".ipynb",
  ".sql",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".bat",
  ".cmd",
  ".ini",
  ".cfg",
  ".conf",
  ".toml",
  ".log",
  ".tex",
  ".bib",
  ".vue",
  ".svelte",
  ".graphql",
  ".gql",
  ".proto",
  ".dockerfile",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".npmrc",
  ".env",
]);

const TEXT_BASENAMES = new Set([
  "readme",
  "license",
  "licence",
  "makefile",
  "dockerfile",
  "procfile",
  "changelog",
  "authors",
  "notice",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".npmrc",
]);

export interface ParsedDocument {
  path: string;
  name: string;
  ext: string;
  kind: ParsedDocKind;
  size: number;
  text: string;
  chars: number;
  summary: string;
  truncated: boolean;
  warning?: string;
}

export function classifyFileKind(filePath: string): ParsedDocKind {
  const base = path.basename(filePath);
  const lowerBase = base.toLowerCase();
  const ext = path.extname(lowerBase);

  if (ext === ".pptx") return "pptx";
  if (ext === ".docx") return "docx";
  if (ext === ".xlsx") return "xlsx";
  if (ext === ".pdf") return "pdf";
  if (IMAGE_EXTS.has(ext)) return "image";

  if (
    lowerBase.endsWith(".env.example") ||
    lowerBase.endsWith(".env.sample") ||
    lowerBase.endsWith(".env.template") ||
    lowerBase.endsWith(".env.local.example")
  ) {
    return "text";
  }

  if (TEXT_EXTS.has(ext)) return "text";
  if (!ext && TEXT_BASENAMES.has(lowerBase)) return "text";

  return "binary";
}

export function decodeXmlEntities(s: string): string {
  if (!s || !s.includes("&")) return s;
  return s.replace(/&(amp|lt|gt|quot|apos|#x[0-9a-fA-F]+|#[0-9]+);/g, (full, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        let code = -1;
        if (entity.startsWith("#x") || entity.startsWith("#X")) {
          code = Number.parseInt(entity.slice(2), 16);
        } else if (entity.startsWith("#")) {
          code = Number.parseInt(entity.slice(1), 10);
        }
        if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
          try {
            return String.fromCodePoint(code);
          } catch {
            return full;
          }
        }
        return full;
      }
    }
  });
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

function extractDrawingParagraphs(xml: string): string[] {
  const out: string[] = [];
  const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
  let pm: RegExpExecArray | null;
  while ((pm = pRe.exec(xml)) !== null) {
    const pBody = pm[1];
    const parts: string[] = [];
    const tokenRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/>|<a:tab\b[^>]*\/>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tokenRe.exec(pBody)) !== null) {
      if (tm[1] !== undefined) {
        parts.push(decodeXmlEntities(tm[1]));
      } else if (tm[0].startsWith("<a:br")) {
        parts.push("\n");
      } else if (tm[0].startsWith("<a:tab")) {
        parts.push("\t");
      }
    }
    const line = parts.join("").trim();
    if (line) out.push(line);
  }
  return out;
}

function extractDrawingTable(tblXml: string): string {
  const rows: string[][] = [];
  const trRe = /<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/g;
  let trm: RegExpExecArray | null;
  while ((trm = trRe.exec(tblXml)) !== null) {
    const cells: string[] = [];
    const tcRe = /<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/g;
    let tcm: RegExpExecArray | null;
    while ((tcm = tcRe.exec(trm[1])) !== null) {
      const cellLines = extractDrawingParagraphs(tcm[1]);
      cells.push(cellLines.join(" "));
    }
    if (cells.length > 0 && cells.some((c) => c.trim().length > 0)) {
      rows.push(cells);
    }
  }
  return formatMarkdownTable(rows);
}

function resolvePptxNotesPath(zip: ZipReader, slideNum: number): string | null {
  const relsPath = `ppt/slides/_rels/slide${slideNum}.xml.rels`;
  const relsXml = zip.readText(relsPath);
  if (relsXml) {
    const relRe = /<Relationship\b[^>]*>/g;
    let m: RegExpExecArray | null;
    while ((m = relRe.exec(relsXml)) !== null) {
      const tag = m[0];
      if (!/Type="[^"]*notesSlide"/i.test(tag)) continue;
      const targetMatch = /Target="([^"]+)"/i.exec(tag);
      if (!targetMatch) continue;
      const target = targetMatch[1].replace(/\\/g, "/");
      const resolved = path.posix.normalize(path.posix.join("ppt/slides", target)).replace(/^\/+/, "");
      if (zip.has(resolved)) return resolved;
    }
  }
  const fallback = `ppt/notesSlides/notesSlide${slideNum}.xml`;
  return zip.has(fallback) ? fallback : null;
}

export function parsePptxBuffer(buf: Buffer): { text: string; slideCount: number; summary: string } {
  const zip = new ZipReader(buf);
  const slideEntries = zip
    .listEntries()
    .map((name) => {
      const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name);
      return m ? { name, num: Number.parseInt(m[1], 10) } : null;
    })
    .filter((x): x is { name: string; num: number } => x !== null)
    .sort((a, b) => a.num - b.num);

  const sections: string[] = [];

  for (let i = 0; i < slideEntries.length; i += 1) {
    const slide = slideEntries[i];
    const xml = zip.readText(slide.name) ?? "";
    const blocks: string[] = [];

    // Process non-table XML chunks and <a:tbl> blocks in document order without duplication.
    const tblRe = /<a:tbl\b[^>]*>[\s\S]*?<\/a:tbl>/g;
    let lastIdx = 0;
    let tm: RegExpExecArray | null;
    while ((tm = tblRe.exec(xml)) !== null) {
      const before = xml.slice(lastIdx, tm.index);
      const beforeLines = extractDrawingParagraphs(before);
      if (beforeLines.length > 0) blocks.push(beforeLines.join("\n"));

      const tableMd = extractDrawingTable(tm[0]);
      if (tableMd) blocks.push(tableMd);
      lastIdx = tm.index + tm[0].length;
    }
    const tail = xml.slice(lastIdx);
    const tailLines = extractDrawingParagraphs(tail);
    if (tailLines.length > 0) blocks.push(tailLines.join("\n"));

    // Speaker notes
    const notesPath = resolvePptxNotesPath(zip, slide.num);
    if (notesPath) {
      const notesRaw = zip.readText(notesPath) ?? "";
      // Remove slide number field placeholder so notes aren't polluted with bare page digits.
      const cleanedNotesXml = notesRaw.replace(/<a:fld\b[^>]*type="slidenum"[^>]*>[\s\S]*?<\/a:fld>/gi, "");
      const notesLines = extractDrawingParagraphs(cleanedNotesXml).filter(
        (line) => line !== String(slide.num) && line !== String(i + 1)
      );
      if (notesLines.length > 0) {
        blocks.push(`> 备注：${notesLines.join(" / ")}`);
      }
    }

    const body = blocks.length > 0 ? blocks.join("\n\n") : "（本页无文本内容）";
    sections.push(`### 第 ${i + 1} 页\n${body}`);
  }

  const slideCount = slideEntries.length;
  const text = sections.join("\n\n").trim();
  const summary = slideCount > 0 ? `${slideCount} 页幻灯片` : "0 页幻灯片（未检测到有效内容）";
  return { text, slideCount, summary };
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

function extractWordTable(tblXml: string): string {
  const rows: string[][] = [];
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
      }
      cells.push(cellParagraphs.join(" "));
      tcPos = tcEnd;
    }

    if (cells.length > 0 && cells.some((c) => c.trim().length > 0)) {
      rows.push(cells);
    }
    pos = trEnd;
  }
  return formatMarkdownTable(rows);
}

export function parseDocxBuffer(buf: Buffer): {
  text: string;
  paragraphCount: number;
  tableCount: number;
  imageCount: number;
  summary: string;
} {
  const zip = new ZipReader(buf);
  const imageCount = zip
    .listEntries()
    .filter((name) => /^word\/media\/.+$/i.test(name) && !name.endsWith("/")).length;

  const docXml = zip.readText("word/document.xml") ?? "";
  const bodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/i.exec(docXml);
  const bodyXml = bodyMatch ? bodyMatch[1] : docXml;

  const blocks: string[] = [];
  let paragraphCount = 0;
  let tableCount = 0;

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
      const md = extractWordTable(fullBlock);
      if (md) {
        tableCount += 1;
        blocks.push(md);
      }
    } else {
      const { text, headingLevel } = extractWordParagraphText(fullBlock);
      if (text) {
        paragraphCount += 1;
        const prefix = headingLevel > 0 ? `${"#".repeat(headingLevel)} ` : "";
        blocks.push(`${prefix}${text}`);
      }
    }

    pos = closeEnd;
  }

  const text = blocks.join("\n\n").trim();
  const summaryParts = [`${paragraphCount} 段文字`];
  if (tableCount > 0) summaryParts.push(`${tableCount} 个表格`);
  if (imageCount > 0) summaryParts.push(`${imageCount} 张图片`);
  return {
    text,
    paragraphCount,
    tableCount,
    imageCount,
    summary: summaryParts.join("，"),
  };
}

function colLettersToIndex(letters: string): number {
  let idx = 0;
  const upper = letters.toUpperCase();
  for (let i = 0; i < upper.length; i += 1) {
    idx = idx * 26 + (upper.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = siRe.exec(xml)) !== null) {
    // Strip phonetic runs <rPh>...</rPh> so Japanese/Chinese furigana don't double-append.
    const cleaned = m[1].replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, "");
    const parts: string[] = [];
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(cleaned)) !== null) {
      parts.push(decodeXmlEntities(tm[1]));
    }
    strings.push(parts.join(""));
  }
  return strings;
}

function resolveWorkbookSheets(zip: ZipReader): Array<{ name: string; path: string }> {
  const wbXml = zip.readText("xl/workbook.xml");
  const relsXml = zip.readText("xl/_rels/workbook.xml.rels");

  const relMap = new Map<string, string>();
  if (relsXml) {
    const relRe = /<Relationship\b[^>]*>/g;
    let m: RegExpExecArray | null;
    while ((m = relRe.exec(relsXml)) !== null) {
      const idM = /Id="([^"]+)"/i.exec(m[0]);
      const targetM = /Target="([^"]+)"/i.exec(m[0]);
      if (idM && targetM) {
        const rawTarget = targetM[1].replace(/\\/g, "/").replace(/^\/+/, "");
        const resolved = rawTarget.startsWith("xl/")
          ? path.posix.normalize(rawTarget)
          : path.posix.normalize(path.posix.join("xl", rawTarget));
        relMap.set(idM[1], resolved);
      }
    }
  }

  const sheets: Array<{ name: string; path: string }> = [];
  if (wbXml) {
    const sheetRe = /<sheet\b[^>]*>/g;
    let idx = 1;
    let m: RegExpExecArray | null;
    while ((m = sheetRe.exec(wbXml)) !== null) {
      const tag = m[0];
      const nameM = /name="([^"]+)"/i.exec(tag);
      const ridM = /r:id="([^"]+)"/i.exec(tag);
      const sheetName = nameM ? decodeXmlEntities(nameM[1]) : `Sheet${idx}`;
      const mapped = ridM ? relMap.get(ridM[1]) : undefined;
      const fallbackPath = `xl/worksheets/sheet${idx}.xml`;
      const sheetPath = mapped && zip.has(mapped) ? mapped : zip.has(fallbackPath) ? fallbackPath : "";
      if (sheetPath) {
        sheets.push({ name: sheetName, path: sheetPath });
      }
      idx += 1;
    }
  }

  if (sheets.length > 0) return sheets;

  return zip
    .listEntries()
    .map((entryPath) => {
      const m = /^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(entryPath);
      return m ? { name: `Sheet${m[1]}`, path: entryPath, num: Number.parseInt(m[1], 10) } : null;
    })
    .filter((x): x is { name: string; path: string; num: number } => x !== null)
    .sort((a, b) => a.num - b.num)
    .map(({ name, path: sheetPath }) => ({ name, path: sheetPath }));
}

export function parseXlsxBuffer(
  buf: Buffer,
  maxRowsPerSheet = 40
): { text: string; sheetCount: number; summary: string } {
  const zip = new ZipReader(buf);
  const sharedStringsXml = zip.readText("xl/sharedStrings.xml");
  const sharedStrings = sharedStringsXml ? parseSharedStrings(sharedStringsXml) : [];
  const sheets = resolveWorkbookSheets(zip);

  const sections: string[] = [];

  for (const sheet of sheets) {
    const xml = zip.readText(sheet.path) ?? "";
    const allRows: string[][] = [];

    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rm: RegExpExecArray | null;
    while ((rm = rowRe.exec(xml)) !== null) {
      const rowBody = rm[1];
      const cells: string[] = [];
      let nextCol = 0;

      const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
      let cm: RegExpExecArray | null;
      while ((cm = cellRe.exec(rowBody)) !== null) {
        const attrs = cm[1];
        const inner = cm[2] ?? "";
        const refM = /\br="([A-Za-z]+)\d+"/i.exec(attrs);
        const colIdx = refM ? colLettersToIndex(refM[1]) : nextCol;
        nextCol = colIdx + 1;
        if (colIdx > 60) continue; // cap runaway wide sheets

        const typeM = /\bt="([^"]+)"/i.exec(attrs);
        const cellType = typeM ? typeM[1] : "";

        let val = "";
        if (cellType === "s") {
          const vM = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
          const idx = vM ? Number.parseInt(vM[1].trim(), 10) : -1;
          val = idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : "";
        } else if (cellType === "inlineStr") {
          const parts: string[] = [];
          const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
          let tm: RegExpExecArray | null;
          while ((tm = tRe.exec(inner)) !== null) {
            parts.push(decodeXmlEntities(tm[1]));
          }
          val = parts.join("");
        } else if (cellType === "b") {
          const vM = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
          val = vM && vM[1].trim() === "1" ? "TRUE" : "FALSE";
        } else {
          const vM = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
          val = vM ? decodeXmlEntities(vM[1].trim()) : "";
        }

        while (cells.length < colIdx) cells.push("");
        cells[colIdx] = val;
      }

      while (cells.length > 0 && !cells[cells.length - 1].trim()) {
        cells.pop();
      }
      if (cells.length > 0 && cells.some((c) => c.trim().length > 0)) {
        allRows.push(cells);
      }
    }

    const totalRows = allRows.length;
    const shownRows = allRows.slice(0, Math.max(1, maxRowsPerSheet));
    const tableMd = shownRows.length > 0 ? formatMarkdownTable(shownRows) : "（空工作表）";
    const truncatedNote =
      totalRows > shownRows.length
        ? `\n\n_（已截断：仅显示前 ${shownRows.length} 行，共 ${totalRows} 行）_`
        : "";
    sections.push(`### 工作表：${sheet.name}（共 ${totalRows} 行）\n${tableMd}${truncatedNote}`);
  }

  const sheetCount = sheets.length;
  const names = sheets
    .slice(0, 4)
    .map((s) => s.name)
    .join("、");
  const summary =
    sheetCount > 0
      ? `${sheetCount} 张工作表${names ? `（${names}${sheetCount > 4 ? " 等" : ""}）` : ""}`
      : "0 张工作表";

  return {
    text: sections.join("\n\n").trim(),
    sheetCount,
    summary,
  };
}

function decodePdfLiteralString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    if (i + 1 >= raw.length) break;
    const next = raw[i + 1];
    if (next === "\r") {
      i += raw[i + 2] === "\n" ? 2 : 1;
      continue;
    }
    if (next === "\n") {
      i += 1;
      continue;
    }
    if (next >= "0" && next <= "7") {
      let oct = next;
      i += 1;
      if (i + 1 < raw.length && raw[i + 1] >= "0" && raw[i + 1] <= "7") {
        oct += raw[i + 1];
        i += 1;
        if (i + 1 < raw.length && raw[i + 1] >= "0" && raw[i + 1] <= "7") {
          oct += raw[i + 1];
          i += 1;
        }
      }
      out += String.fromCharCode(Number.parseInt(oct, 8) & 0xff);
      continue;
    }
    i += 1;
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "(":
      case ")":
      case "\\":
        out += next;
        break;
      default:
        out += next;
        break;
    }
  }
  return out;
}

function decodePdfHexString(hexRaw: string): string {
  const clean = hexRaw.replace(/[^0-9a-fA-F]/g, "");
  if (!clean) return "";
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = Buffer.from(padded, "hex");
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    // UTF-16BE with BOM
    const units: number[] = [];
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      units.push((bytes[i] << 8) | bytes[i + 1]);
    }
    return String.fromCharCode(...units);
  }
  if (bytes.length >= 4 && bytes.length % 2 === 0 && bytes[0] === 0x00 && bytes[2] === 0x00) {
    const units: number[] = [];
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      units.push((bytes[i] << 8) | bytes[i + 1]);
    }
    return String.fromCharCode(...units);
  }
  return bytes.toString("latin1");
}

function readPdfBalancedParen(src: string, startOpenParen: number): { value: string; nextIdx: number } {
  let depth = 0;
  let i = startOpenParen;
  let escaped = false;
  for (; i < src.length; i += 1) {
    const ch = src[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return {
          value: src.slice(startOpenParen + 1, i),
          nextIdx: i + 1,
        };
      }
    }
  }
  return { value: src.slice(startOpenParen + 1), nextIdx: src.length };
}

function extractTextFromPdfContent(content: string): string[] {
  const lines: string[] = [];
  const btRe = /\bBT\b([\s\S]*?)\bET\b/g;
  let bm: RegExpExecArray | null;

  while ((bm = btRe.exec(content)) !== null) {
    const block = bm[1];
    let currentLine = "";
    let i = 0;

    const flushLine = () => {
      const trimmed = currentLine.replace(/[ \t]+/g, " ").trim();
      if (trimmed) lines.push(trimmed);
      currentLine = "";
    };

    while (i < block.length) {
      const ch = block[i];

      // Skip comments
      if (ch === "%") {
        const nl = block.indexOf("\n", i);
        i = nl < 0 ? block.length : nl + 1;
        continue;
      }

      // Literal string (...) followed by Tj / ' / "
      if (ch === "(") {
        const { value, nextIdx } = readPdfBalancedParen(block, i);
        const after = block.slice(nextIdx, nextIdx + 12).trimStart();
        if (/^(?:Tj|'|")(?=\s|$|\/|\(|\[|<)/.test(after)) {
          currentLine += decodePdfLiteralString(value);
          if (after.startsWith("'") || after.startsWith('"')) {
            flushLine();
          }
        }
        i = nextIdx;
        continue;
      }

      // Hex string <...> (not dictionary <<...>>) followed by Tj
      if (ch === "<" && block[i + 1] !== "<") {
        const end = block.indexOf(">", i + 1);
        if (end > i) {
          const hex = block.slice(i + 1, end);
          const after = block.slice(end + 1, end + 12).trimStart();
          if (/^(?:Tj|'|")(?=\s|$|\/|\(|\[|<)/.test(after)) {
            currentLine += decodePdfHexString(hex);
          }
          i = end + 1;
          continue;
        }
      }

      // Array [...] TJ
      if (ch === "[") {
        let j = i + 1;
        let arrText = "";
        while (j < block.length && block[j] !== "]") {
          if (block[j] === "(") {
            const { value, nextIdx } = readPdfBalancedParen(block, j);
            arrText += decodePdfLiteralString(value);
            j = nextIdx;
          } else if (block[j] === "<" && block[j + 1] !== "<") {
            const end = block.indexOf(">", j + 1);
            if (end < 0) break;
            arrText += decodePdfHexString(block.slice(j + 1, end));
            j = end + 1;
          } else if (/[-+\d.]/.test(block[j])) {
            const numM = /^[-+]?\d+(?:\.\d+)?/.exec(block.slice(j));
            if (numM) {
              const num = Number.parseFloat(numM[0]);
              if (num <= -180 && arrText.length > 0 && !arrText.endsWith(" ")) {
                arrText += " ";
              }
              j += numM[0].length;
            } else {
              j += 1;
            }
          } else {
            j += 1;
          }
        }
        const closeBracket = j < block.length && block[j] === "]" ? j + 1 : j;
        const after = block.slice(closeBracket, closeBracket + 12).trimStart();
        if (/^TJ(?=\s|$|\/|\(|\[|<)/.test(after)) {
          currentLine += arrText;
        }
        i = closeBracket;
        continue;
      }

      // Line positioning operators -> newline break
      if (ch === "T" && i + 1 < block.length) {
        const op2 = block[i + 1];
        const prevCh = i > 0 ? block[i - 1] : " ";
        const nextCh = i + 2 < block.length ? block[i + 2] : " ";
        if (
          (op2 === "*" || op2 === "d" || op2 === "D" || op2 === "m") &&
          /[\s\])>]/.test(prevCh) &&
          /[\s([/<]/.test(nextCh)
        ) {
          if (currentLine.trim()) flushLine();
          i += 2;
          continue;
        }
      }

      i += 1;
    }

    flushLine();
  }

  return lines;
}

function cleanPdfLines(lines: string[]): string {
  const cleaned = lines
    .map((l) => l.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim())
    .filter((l) => l.length > 0);
  const joined = cleaned.join("\n").trim();
  if (!joined) return "";

  // Check if output contains meaningful readable characters (ASCII letters/digits or CJK).
  const readableMatches = joined.match(/[A-Za-z0-9\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g);
  const readableCount = readableMatches ? readableMatches.length : 0;
  if (readableCount < 3) return "";
  if (joined.length >= 20 && readableCount / joined.length < 0.2) return "";
  return joined;
}

export function parsePdfBuffer(buf: Buffer): {
  text: string;
  pageCount: number;
  summary: string;
  warning?: string;
} {
  const latin = buf.toString("latin1");
  const pageMatches = latin.match(/\/Type\s*\/Page\b(?!s)/g);
  let pageCount = pageMatches ? pageMatches.length : 0;
  if (pageCount === 0) {
    const countMatch = /\/Count\s+(\d+)/.exec(latin);
    if (countMatch) {
      pageCount = Number.parseInt(countMatch[1], 10) || 0;
    } else if (latin.startsWith("%PDF-")) {
      pageCount = 1;
    }
  }

  const allLines: string[] = [];
  let totalDecompressed = 0;

  // Scan binary stream ... endstream regions directly on Buffer so FlateDecode payloads stay intact.
  const streamMarker = Buffer.from("stream");
  const endstreamMarker = Buffer.from("endstream");
  let pos = 0;

  while (pos < buf.length && totalDecompressed < MAX_PDF_TOTAL_DECOMPRESSED_BYTES) {
    const sIdx = buf.indexOf(streamMarker, pos);
    if (sIdx < 0) break;

    // Ensure "stream" is not part of "endstream" or another identifier.
    const prevByte = sIdx > 0 ? buf[sIdx - 1] : 0x20;
    const afterStart = sIdx + streamMarker.length;
    const nextByte = afterStart < buf.length ? buf[afterStart] : 0;
    const isLineEndingAfter =
      nextByte === 0x0a || (nextByte === 0x0d && buf[afterStart + 1] === 0x0a) || nextByte === 0x0d;

    if (
      (prevByte >= 0x41 && prevByte <= 0x5a) ||
      (prevByte >= 0x61 && prevByte <= 0x7a) ||
      !isLineEndingAfter
    ) {
      pos = afterStart;
      continue;
    }

    const dataStart =
      nextByte === 0x0d && buf[afterStart + 1] === 0x0a ? afterStart + 2 : afterStart + 1;
    const eIdx = buf.indexOf(endstreamMarker, dataStart);
    if (eIdx < 0) break;

    let dataEnd = eIdx;
    if (dataEnd > dataStart && buf[dataEnd - 1] === 0x0a) dataEnd -= 1;
    if (dataEnd > dataStart && buf[dataEnd - 1] === 0x0d) dataEnd -= 1;

    const dictStart = Math.max(0, sIdx - 512);
    const dictText = buf.subarray(dictStart, sIdx).toString("latin1");
    const isImageStream = /\/Subtype\s*\/Image\b/.test(dictText);
    const isFlate = /\/FlateDecode\b/.test(dictText);

    if (!isImageStream && dataEnd > dataStart) {
      const slice = buf.subarray(dataStart, dataEnd);
      let decoded: Buffer | null = null;
      if (isFlate) {
        try {
          decoded = zlib.inflateSync(slice, { maxOutputLength: MAX_PDF_STREAM_OUT_BYTES });
        } catch {
          try {
            decoded = zlib.inflateRawSync(slice, { maxOutputLength: MAX_PDF_STREAM_OUT_BYTES });
          } catch {
            decoded = null;
          }
        }
      } else {
        decoded = slice.length <= MAX_PDF_STREAM_OUT_BYTES ? slice : null;
      }

      if (decoded) {
        totalDecompressed += decoded.length;
        const textChunk = decoded.toString("latin1");
        if (textChunk.includes("BT") && textChunk.includes("ET")) {
          allLines.push(...extractTextFromPdfContent(textChunk));
        }
      }
    }

    pos = eIdx + endstreamMarker.length;
  }

  // Fallback for tiny PDFs with raw uncompressed BT...ET outside streams
  if (allLines.length === 0 && latin.includes("BT") && latin.includes("ET")) {
    allLines.push(...extractTextFromPdfContent(latin));
  }

  const text = cleanPdfLines(allLines);
  if (!text) {
    return {
      text: "",
      pageCount,
      summary: `${pageCount} 页 PDF（未提取到文字）`,
      warning: "该 PDF 可能是扫描图片或特殊字体编码，纯本地未能提取到文字，建议转为图片或文本后查看",
    };
  }

  return {
    text,
    pageCount,
    summary: `${pageCount} 页 PDF`,
  };
}

function readImageDimensions(buf: Buffer, ext: string): { width: number; height: number } | null {
  try {
    // PNG: signature + IHDR
    if (
      buf.length >= 24 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47
    ) {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }

    // GIF: GIF87a / GIF89a
    if (
      buf.length >= 10 &&
      buf[0] === 0x47 &&
      buf[1] === 0x49 &&
      buf[2] === 0x46
    ) {
      const width = buf.readUInt16LE(6);
      const height = buf.readUInt16LE(8);
      if (width > 0 && height > 0) return { width, height };
    }

    // BMP: BM
    if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
      const width = Math.abs(buf.readInt32LE(18));
      const height = Math.abs(buf.readInt32LE(22));
      if (width > 0 && height > 0) return { width, height };
    }

    // JPEG: scan SOF markers
    if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < buf.length) {
        if (buf[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        while (offset < buf.length && buf[offset] === 0xff) offset += 1;
        if (offset >= buf.length) break;
        const marker = buf[offset];
        offset += 1;
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          continue;
        }
        if (offset + 2 > buf.length) break;
        const segLen = buf.readUInt16BE(offset);
        if (
          marker === 0xc0 ||
          marker === 0xc1 ||
          marker === 0xc2 ||
          marker === 0xc3 ||
          marker === 0xc5 ||
          marker === 0xc6 ||
          marker === 0xc7 ||
          marker === 0xc9 ||
          marker === 0xca ||
          marker === 0xcb ||
          marker === 0xcd ||
          marker === 0xce ||
          marker === 0xcf
        ) {
          if (offset + 7 <= buf.length) {
            const height = buf.readUInt16BE(offset + 3);
            const width = buf.readUInt16BE(offset + 5);
            if (width > 0 && height > 0) return { width, height };
          }
          break;
        }
        if (segLen < 2) break;
        offset += segLen;
      }
    }

    // WebP: RIFF....WEBP
    if (
      buf.length >= 30 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
      const chunk = buf.subarray(12, 16).toString("ascii");
      if (chunk === "VP8X" && buf.length >= 30) {
        const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        return { width, height };
      }
      if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        const width = buf.readUInt16LE(26) & 0x3fff;
        const height = buf.readUInt16LE(28) & 0x3fff;
        if (width > 0 && height > 0) return { width, height };
      }
      if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
        const bits = buf.readUInt32LE(21);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        return { width, height };
      }
    }

    // SVG: quick attribute probe
    if (ext === ".svg") {
      const head = buf.subarray(0, 1024).toString("utf8");
      const wM = /\bwidth="(\d+(?:\.\d+)?)/i.exec(head);
      const hM = /\bheight="(\d+(?:\.\d+)?)/i.exec(head);
      if (wM && hM) {
        return { width: Math.round(Number(wM[1])), height: Math.round(Number(hM[1])) };
      }
    }
  } catch {
    return null;
  }
  return null;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function applyTruncation(rawText: string, maxChars: number): { text: string; truncated: boolean } {
  const limit = Math.max(64, maxChars);
  if (rawText.length <= limit) {
    return { text: rawText, truncated: false };
  }
  const suffix = `\n...（已截断，原长 ${rawText.length} 字）`;
  const sliceLen = Math.max(0, limit - suffix.length);
  return {
    text: `${rawText.slice(0, sliceLen)}${suffix}`,
    truncated: true,
  };
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(/[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/g);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = Math.max(0, text.length - cjkCount);
  return Math.ceil(cjkCount * 0.75 + otherCount * 0.28);
}

export function parseLocalFile(filePath: string, opts?: { maxChars?: number }): ParsedDocument {
  const maxChars = opts?.maxChars ?? 16000;
  const absPath = path.resolve(filePath);
  const name = path.basename(absPath);
  const ext = path.extname(name).toLowerCase();
  const kind = classifyFileKind(absPath);

  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch (err) {
    return {
      path: absPath,
      name,
      ext,
      kind,
      size: 0,
      text: "",
      chars: 0,
      summary: "文件不存在或无法读取",
      truncated: false,
      warning: err instanceof Error ? err.message : "无法读取文件",
    };
  }

  if (!stat.isFile()) {
    return {
      path: absPath,
      name,
      ext,
      kind,
      size: stat.size,
      text: "",
      chars: 0,
      summary: "非普通文件",
      truncated: false,
      warning: "目标路径不是普通文件",
    };
  }

  if (stat.size > MAX_LOCAL_FILE_BYTES) {
    return {
      path: absPath,
      name,
      ext,
      kind,
      size: stat.size,
      text: "",
      chars: 0,
      summary: `超大文件（${formatByteSize(stat.size)}）`,
      truncated: false,
      warning: `文件体积 ${formatByteSize(stat.size)} 超过 25 MB 上限，已跳过本地解析`,
    };
  }

  try {
    if (kind === "pptx") {
      const buf = fs.readFileSync(absPath);
      const res = parsePptxBuffer(buf);
      const { text, truncated } = applyTruncation(res.text, maxChars);
      return {
        path: absPath,
        name,
        ext,
        kind,
        size: stat.size,
        text,
        chars: text.length,
        summary: res.summary,
        truncated,
      };
    }

    if (kind === "docx") {
      const buf = fs.readFileSync(absPath);
      const res = parseDocxBuffer(buf);
      const { text, truncated } = applyTruncation(res.text, maxChars);
      return {
        path: absPath,
        name,
        ext,
        kind,
        size: stat.size,
        text,
        chars: text.length,
        summary: res.summary,
        truncated,
      };
    }

    if (kind === "xlsx") {
      const buf = fs.readFileSync(absPath);
      const res = parseXlsxBuffer(buf);
      const { text, truncated } = applyTruncation(res.text, maxChars);
      return {
        path: absPath,
        name,
        ext,
        kind,
        size: stat.size,
        text,
        chars: text.length,
        summary: res.summary,
        truncated,
      };
    }

    if (kind === "pdf") {
      const buf = fs.readFileSync(absPath);
      const res = parsePdfBuffer(buf);
      const { text, truncated } = applyTruncation(res.text, maxChars);
      return {
        path: absPath,
        name,
        ext,
        kind,
        size: stat.size,
        text,
        chars: text.length,
        summary: res.summary,
        truncated,
        warning: res.warning,
      };
    }

    if (kind === "image") {
      // Read up to 64 KB for header/dimension extraction
      const fd = fs.openSync(absPath, "r");
      let headBuf: Buffer;
      try {
        const readLen = Math.min(stat.size, 65536);
        headBuf = Buffer.alloc(readLen);
        fs.readSync(fd, headBuf, 0, readLen, 0);
      } finally {
        fs.closeSync(fd);
      }
      const dims = readImageDimensions(headBuf, ext);
      const dimStr = dims ? `${dims.width}x${dims.height}` : "未知尺寸";
      const sizeStr = formatByteSize(stat.size);
      const text = `[图片文件: ${name}, ${dimStr}, ${sizeStr}]`;
      return {
        path: absPath,
        name,
        ext,
        kind,
        size: stat.size,
        text,
        chars: text.length,
        summary: `图片 ${dimStr}（${sizeStr}）`,
        truncated: false,
      };
    }

    if (kind === "text") {
      const buf = fs.readFileSync(absPath);
      const probeLen = Math.min(buf.length, 8192);
      const isUtf16Bom =
        buf.length >= 2 &&
        ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff));

      if (!isUtf16Bom) {
        for (let i = 0; i < probeLen; i += 1) {
          if (buf[i] === 0x00) {
            return {
              path: absPath,
              name,
              ext,
              kind: "binary",
              size: stat.size,
              text: `[二进制文件: ${name}, ${formatByteSize(stat.size)}]`,
              chars: 0,
              summary: `检测到二进制内容（${formatByteSize(stat.size)}）`,
              truncated: false,
              warning: "文件包含 NUL 字节，疑似二进制文件，已跳过文本提取",
            };
          }
        }
      }

      let rawText = buf.toString("utf8");
      if (rawText.charCodeAt(0) === 0xfeff) {
        rawText = rawText.slice(1);
      }
      const lineCount = rawText.length === 0 ? 0 : rawText.split(/\r?\n/).length;
      const { text, truncated } = applyTruncation(rawText, maxChars);
      return {
        path: absPath,
        name,
        ext,
        kind,
        size: stat.size,
        text,
        chars: text.length,
        summary: `${lineCount} 行文本（${formatByteSize(stat.size)}）`,
        truncated,
      };
    }

    const sizeStr = formatByteSize(stat.size);
    const text = `[二进制文件: ${name}, ${sizeStr}]`;
    return {
      path: absPath,
      name,
      ext,
      kind: "binary",
      size: stat.size,
      text,
      chars: text.length,
      summary: `二进制文件（${sizeStr}）`,
      truncated: false,
      warning: "该格式为二进制文件，暂不支持纯本地文本提取",
    };
  } catch (err) {
    return {
      path: absPath,
      name,
      ext,
      kind,
      size: stat.size,
      text: "",
      chars: 0,
      summary: "解析失败",
      truncated: false,
      warning: err instanceof Error ? err.message : "解析文档时发生异常",
    };
  }
}
