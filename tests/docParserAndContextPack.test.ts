import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createZipBuffer } from "../server/zipUtil.ts";
import {
  classifyFileKind,
  decodeXmlEntities,
  estimateTokens,
  parseDocxBuffer,
  parseLocalFile,
  parsePdfBuffer,
  parsePptxBuffer,
  parseXlsxBuffer,
} from "../server/docParser.ts";
import {
  buildContextPack,
  buildOneShotBriefPrompt,
  ContextPackManager,
  extractQueryKeywords,
  scanProjectFiles,
} from "../server/contextPack.ts";

function buildSamplePptx(): Buffer {
  const slide1 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:txBody>
      <a:p><a:r><a:t>AgentDesk 项目汇报</a:t></a:r></a:p>
      <a:p><a:r><a:t>核心目标：0 额度本地解析 &amp; 国外大脑协同</a:t></a:r></a:p>
    </p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:sld>`;

  const slide2 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:txBody>
      <a:p><a:r><a:t>里程碑进度表</a:t></a:r></a:p>
    </p:txBody></p:sp>
    <p:graphicFrame><a:graphic><a:graphicData><a:tbl>
      <a:tr>
        <a:tc><a:txBody><a:p><a:r><a:t>模块</a:t></a:r></a:p></a:txBody></a:tc>
        <a:tc><a:txBody><a:p><a:r><a:t>状态</a:t></a:r></a:p></a:txBody></a:tc>
      </a:tr>
      <a:tr>
        <a:tc><a:txBody><a:p><a:r><a:t>文档解析器</a:t></a:r></a:p></a:txBody></a:tc>
        <a:tc><a:txBody><a:p><a:r><a:t>已完成</a:t></a:r></a:p></a:txBody></a:tc>
      </a:tr>
    </a:tbl></a:graphicData></a:graphic></p:graphicFrame>
  </p:spTree></p:cSld>
</p:sld>`;

  const slide10 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:txBody>
      <a:p><a:r><a:t>总结与下一步行动</a:t></a:r></a:p>
    </p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:sld>`;

  const notes1 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:txBody>
      <a:p><a:r><a:t>演讲提示：强调无需上传附件即可喂给 Gemini 与 Claude</a:t></a:r></a:p>
      <a:p><a:fld id="{1}" type="slidenum"><a:t>1</a:t></a:fld></a:p>
    </p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:notes>`;

  return createZipBuffer([
    { name: "ppt/slides/slide10.xml", data: slide10 },
    { name: "ppt/slides/slide1.xml", data: slide1 },
    { name: "ppt/slides/slide2.xml", data: slide2 },
    { name: "ppt/notesSlides/notesSlide1.xml", data: notes1 },
  ]);
}

function buildSampleDocx(): Buffer {
  const properDocXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>系统架构设计书</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>1. 核心需求</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>支持纯本地提取</w:t><w:tab/><w:t>零第三方依赖</w:t><w:br/><w:t>兼容 Windows &amp; macOS</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>格式</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>解析方式</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>DOCX</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>ZipReader</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`;

  return createZipBuffer([
    { name: "word/document.xml", data: properDocXml },
    { name: "word/media/image1.png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
    { name: "word/media/chart2.jpg", data: Buffer.from([0xff, 0xd8, 0xff, 0xe0]) },
  ]);
}

function buildSampleXlsx(): Buffer {
  const sharedStrings = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4">
  <si><t>指标名称</t></si>
  <si><t>数值</t></si>
  <si><r><t>响应</t></r><r><t>耗时</t></r></si>
  <si><t>通过</t></si>
</sst>`;

  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="核心指标" sheetId="1" r:id="rId1"/>
    <sheet name="参数配置" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`;

  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`;

  const sheet1 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="D1" t="inlineStr"><is><t>结论</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>2</v></c>
      <c r="B2"><v>42</v></c>
      <c r="D2" t="s"><v>3</v></c>
    </row>
    <row r="3">
      <c r="A3" t="inlineStr"><is><t>启用缓存</t></is></c>
      <c r="B3" t="b"><v>1</v></c>
    </row>
  </sheetData>
</worksheet>`;

  const sheet2 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>KEY</t></is></c>
      <c r="B1" t="inlineStr"><is><t>VALUE</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>MAX_CHARS</t></is></c>
      <c r="B2"><v>12000</v></c>
    </row>
  </sheetData>
</worksheet>`;

  return createZipBuffer([
    { name: "xl/sharedStrings.xml", data: sharedStrings },
    { name: "xl/workbook.xml", data: workbook },
    { name: "xl/_rels/workbook.xml.rels", data: rels },
    { name: "xl/worksheets/sheet1.xml", data: sheet1 },
    { name: "xl/worksheets/sheet2.xml", data: sheet2 },
  ]);
}

function buildMinimalFlatePdf(contentStream: string): Buffer {
  const compressed = zlib.deflateSync(Buffer.from(contentStream, "latin1"));
  const head = Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n` +
      `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n` +
      `3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n` +
      `4 0 obj << /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`,
    "latin1"
  );
  const tail = Buffer.from(`\nendstream\nendobj\n%%EOF\n`, "latin1");
  return Buffer.concat([head, compressed, tail]);
}

function buildMinimalPng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  // IHDR length = 13
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 2; // RGB
  return buf;
}

test("classifyFileKind, decodeXmlEntities, and estimateTokens handle edge cases accurately", () => {
  assert.equal(classifyFileKind("deck.pptx"), "pptx");
  assert.equal(classifyFileKind("report.DOCX"), "docx");
  assert.equal(classifyFileKind("metrics.xlsx"), "xlsx");
  assert.equal(classifyFileKind("spec.pdf"), "pdf");
  assert.equal(classifyFileKind("diagram.png"), "image");
  assert.equal(classifyFileKind(".env.example"), "text");
  assert.equal(classifyFileKind("src/main.ts"), "text");
  assert.equal(classifyFileKind("archive.bin"), "binary");

  assert.equal(
    decodeXmlEntities("A &amp; B &lt;tag&gt; &quot;hi&quot; &apos;ok&apos; &#x4E2D;&#25991; &amp;lt;"),
    `A & B <tag> "hi" 'ok' 中文 &lt;`
  );

  assert.equal(estimateTokens(""), 0);
  assert.ok(estimateTokens("你好世界") === 3);
  assert.ok(estimateTokens("Hello AgentDesk") >= 4);
});

test("parsePptxBuffer extracts slides in numeric order, formats tables, and includes speaker notes", () => {
  const pptxBuf = buildSamplePptx();
  const parsed = parsePptxBuffer(pptxBuf);

  assert.equal(parsed.slideCount, 3);
  assert.match(parsed.summary, /3 页幻灯片/);

  const idx1 = parsed.text.indexOf("### 第 1 页");
  const idx2 = parsed.text.indexOf("### 第 2 页");
  const idx3 = parsed.text.indexOf("### 第 3 页");
  assert.ok(idx1 >= 0 && idx2 > idx1 && idx3 > idx2, "slides must be ordered 1 -> 2 -> 10");

  assert.match(parsed.text, /AgentDesk 项目汇报/);
  assert.match(parsed.text, /0 额度本地解析 & 国外大脑协同/);
  assert.match(parsed.text, /> 备注：演讲提示：强调无需上传附件即可喂给 Gemini 与 Claude/);
  assert.match(parsed.text, /\| 模块 \| 状态 \|/);
  assert.match(parsed.text, /\| 文档解析器 \| 已完成 \|/);
  assert.match(parsed.text, /总结与下一步行动/);
});

test("parseDocxBuffer extracts headings, paragraphs, Markdown tables, and counts embedded images", () => {
  const docxBuf = buildSampleDocx();
  const parsed = parseDocxBuffer(docxBuf);

  assert.equal(parsed.paragraphCount, 3);
  assert.equal(parsed.tableCount, 1);
  assert.equal(parsed.imageCount, 2);
  assert.match(parsed.summary, /3 段文字/);
  assert.match(parsed.summary, /1 个表格/);
  assert.match(parsed.summary, /2 张图片/);

  assert.match(parsed.text, /# 系统架构设计书/);
  assert.match(parsed.text, /## 1\. 核心需求/);
  assert.match(parsed.text, /支持纯本地提取\t零第三方依赖\n兼容 Windows & macOS/);
  assert.match(parsed.text, /\| 格式 \| 解析方式 \|/);
  assert.match(parsed.text, /\| DOCX \| ZipReader \|/);
});

test("parseXlsxBuffer extracts sharedStrings, workbook sheets, sparse columns, and row truncation", () => {
  const xlsxBuf = buildSampleXlsx();
  const parsed = parseXlsxBuffer(xlsxBuf, 2);

  assert.equal(parsed.sheetCount, 2);
  assert.match(parsed.summary, /2 张工作表/);
  assert.match(parsed.text, /### 工作表：核心指标（共 3 行）/);
  assert.match(parsed.text, /\| 指标名称 \| 数值 \|  \| 结论 \|/);
  assert.match(parsed.text, /\| 响应耗时 \| 42 \|  \| 通过 \|/);
  assert.match(parsed.text, /已截断：仅显示前 2 行，共 3 行/);
  assert.match(parsed.text, /### 工作表：参数配置（共 2 行）/);
  assert.match(parsed.text, /\| MAX_CHARS \| 12000 \|/);
});

test("parsePdfBuffer decodes FlateDecode streams and returns clean warning for scanned/empty PDFs", () => {
  const pdfWithText = buildMinimalFlatePdf(
    `BT /F1 12 Tf 72 720 Td (Hello AgentDesk) Tj T* [(Zero) -220 (Quota)] TJ T* <FEFF4E2D6587> Tj ET`
  );
  const parsed = parsePdfBuffer(pdfWithText);

  assert.equal(parsed.pageCount, 1);
  assert.equal(parsed.warning, undefined);
  assert.match(parsed.text, /Hello AgentDesk/);
  assert.match(parsed.text, /Zero Quota/);
  assert.match(parsed.text, /中文/);

  // Scanned image-only PDF with no text objects
  const scannedPdf = Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Page /Parent 2 0 R >> endobj\n` +
      `2 0 obj << /Type /XObject /Subtype /Image /Length 6 >>\nstream\n\x00\xff\x12\x34\x56\x78\nendstream\nendobj\n%%EOF`,
    "latin1"
  );
  const scanned = parsePdfBuffer(scannedPdf);
  assert.equal(scanned.pageCount, 1);
  assert.equal(scanned.text, "");
  assert.ok(scanned.warning && scanned.warning.includes("扫描图片"));
});

test("buildContextPack blocks path traversal, enforces budget, and ContextPackManager handles brief + autoScanDocs", () => {
  const outerDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-ctxpack-test-"));
  const workDir = path.join(outerDir, "project");
  fs.mkdirSync(path.join(workDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "node_modules", "ignored-pkg"), { recursive: true });

  // Secret outside workDir that MUST NOT be readable
  fs.writeFileSync(path.join(outerDir, "secret.txt"), "TOP_SECRET_CREDENTIAL_DO_NOT_LEAK", "utf8");

  // Project files inside workDir
  fs.writeFileSync(path.join(workDir, "deck.pptx"), buildSamplePptx());
  fs.writeFileSync(
    path.join(workDir, "src", "train.py"),
    `def train():\n    # ` + "x".repeat(900) + `\n    return 42\n`,
    "utf8"
  );
  fs.writeFileSync(path.join(workDir, "data.csv"), "id,score\n1,98.5\n2,99.1\n", "utf8");
  fs.writeFileSync(path.join(workDir, "preview.png"), buildMinimalPng(320, 240));
  fs.writeFileSync(path.join(workDir, "node_modules", "ignored-pkg", "index.js"), "ignored", "utf8");

  try {
    // 1. parseLocalFile extracts PNG dimensions cleanly
    const imgParsed = parseLocalFile(path.join(workDir, "preview.png"));
    assert.equal(imgParsed.kind, "image");
    assert.match(imgParsed.text, /320x240/);

    // 2. scanProjectFiles skips node_modules and prioritizes rich docs (pptx) first
    const scanned = scanProjectFiles(workDir);
    assert.equal(scanned.some((f) => f.relativePath.includes("node_modules")), false);
    assert.equal(scanned[0]?.relativePath, "deck.pptx");

    // 3. Path traversal is strictly blocked
    const safePack = buildContextPack(workDir, {
      selectedPaths: ["../secret.txt", "..\\secret.txt", path.join(outerDir, "secret.txt"), "deck.pptx", "data.csv"],
      maxChars: 8000,
    });
    assert.equal(safePack.packText.includes("TOP_SECRET_CREDENTIAL_DO_NOT_LEAK"), false);
    assert.equal(safePack.selectedPaths.includes("../secret.txt"), false);
    assert.ok(safePack.selectedPaths.includes("deck.pptx"));
    assert.ok(safePack.selectedPaths.includes("data.csv"));
    assert.match(safePack.packText, /AgentDesk 项目汇报/);
    assert.match(safePack.packText, /id,score/);

    // 4. Budget cap works strictly
    const tightPack = buildContextPack(workDir, {
      maxChars: 550,
      perFileMaxChars: 300,
    });
    assert.ok(tightPack.totalChars <= 550, `expected <= 550 chars, got ${tightPack.totalChars}`);
    assert.equal(tightPack.truncated, true);
    assert.ok(tightPack.estimatedTokens > 0);

    // 5. buildOneShotBriefPrompt includes goal and packText
    const briefPrompt = buildOneShotBriefPrompt(safePack, "提炼所有验收指标");
    assert.match(briefPrompt, /2200 字/);
    assert.match(briefPrompt, /提炼所有验收指标/);
    assert.match(briefPrompt, /AgentDesk 项目汇报/);

    // 6. ContextPackManager persistence, brief preference, and autoScanDocs
    const storePath = path.join(outerDir, "context-packs.json");
    const mgr = new ContextPackManager({ storePath });

    // Unpinned + autoScanDocs: true auto-extracts local PPTX
    const autoInjection = mgr.getPromptInjection("conv-auto", workDir, { autoScanDocs: true });
    assert.match(autoInjection, /项目资料包（本地 0 额度提取/);
    assert.match(autoInjection, /AgentDesk 项目汇报/);

    // Unpinned + autoScanDocs: false returns empty
    assert.equal(mgr.getPromptInjection("conv-auto", workDir, { autoScanDocs: false }), "");

    // Pin pack -> returns packText
    mgr.set("conv-1", safePack);
    const pinnedInjection = mgr.getPromptInjection("conv-1", workDir);
    assert.match(pinnedInjection, /AgentDesk 项目汇报/);

    // Set 1-shot brief -> returns briefText instead of full packText and persists across reload
    mgr.setBrief("conv-1", "## 1 发简报\n- 核心目标：零额度解析", "doubao");
    const briefInjection = mgr.getPromptInjection("conv-1", workDir);
    assert.match(briefInjection, /1 发简报/);
    assert.match(briefInjection, /零额度解析/);
    assert.equal(briefInjection.includes("id,score"), false);

    // Reload from disk verifies atomic JSON persistence
    const reloaded = new ContextPackManager({ storePath });
    const reloadedSnap = reloaded.get("conv-1");
    assert.ok(reloadedSnap);
    assert.equal(reloadedSnap?.briefGeneratedBy, "doubao");
    assert.match(reloaded.getPromptInjection("conv-1", workDir), /零额度解析/);

    // Clear removes from memory and disk
    assert.equal(reloaded.clear("conv-1"), true);
    assert.equal(reloaded.get("conv-1"), null);
  } finally {
    fs.rmSync(outerDir, { recursive: true, force: true });
  }
});

function buildTwentySlidePptx(): Buffer {
  const entries: Array<{ name: string; data: string }> = [];
  for (let i = 1; i <= 20; i += 1) {
    const body =
      i === 18
        ? "第18页核心结论：净利润公式 = 营业收入 - 渠道成本 - 税费支出（核心考核指标 PROFIT_FORMULA_V2）"
        : `常规背景说明第 ${i} 页：` + "项目背景介绍与常规数据汇总。".repeat(30);
    entries.push({
      name: `ppt/slides/slide${i}.xml`,
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody>
    <a:p><a:r><a:t>议题 ${i}</a:t></a:r></a:p>
    <a:p><a:r><a:t>${body}</a:t></a:r></a:p>
  </p:txBody></p:sp></p:spTree></p:cSld>
</p:sld>`,
    });
  }
  return createZipBuffer(entries);
}

test("buildContextPack & getAutoContextForTurn prioritize files and slice matching slides/windows by query keywords", () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-query-pack-"));
  fs.mkdirSync(path.join(workDir, "src"), { recursive: true });

  try {
    // 1. Long 20-slide PPTX (~9000+ chars) with target formula on Slide 18
    fs.writeFileSync(path.join(workDir, "annual_deck.pptx"), buildTwentySlidePptx());

    // 2. Unrelated newer markdown file
    fs.writeFileSync(
      path.join(workDir, "README.md"),
      "# Generic Overview\n" + "Unrelated boilerplate paragraph.\n".repeat(80),
      "utf8"
    );

    // 3. Long code file (~7000 chars) where target function is near line 180
    const codeLines: string[] = ["// calc_profit module header"];
    for (let i = 1; i <= 170; i += 1) {
      codeLines.push(`export function helper_${i}(x: number) { return x + ${i}; } // filler line padding`);
    }
    codeLines.push("export function computeTaxRounding(revenue: number, taxRate: number) {");
    codeLines.push("  // TARGET_TAX_ROUNDING_FIX: bank rounding precision check");
    codeLines.push("  return Math.round(revenue * taxRate * 100) / 100;");
    codeLines.push("}");
    for (let i = 171; i <= 210; i += 1) {
      codeLines.push(`export function tail_${i}(x: number) { return x * ${i}; }`);
    }
    fs.writeFileSync(path.join(workDir, "src", "calc_profit.js"), codeLines.join("\n"), "utf8");

    // Verify extractQueryKeywords captures filenames, EN tokens, slide numbers, and CN chunks minus stopwords
    const kw = extractQueryKeywords("请帮我看看 annual_deck.pptx 第 18 页里的净利润公式和 calc_profit.js 的 taxRate");
    assert.ok(kw.slideNumbers.includes(18));
    assert.ok(kw.filenames.includes("annual_deck.pptx"));
    assert.ok(kw.filenames.includes("calc_profit.js"));
    assert.ok(kw.tokens.includes("taxrate"));
    assert.ok(kw.tokens.some((t) => t.includes("净利润") || t.includes("公式")));

    // Test A: Long PPTX query hits Slide 18 even with tight perFileMaxChars=1800
    const slidePack = buildContextPack(workDir, {
      maxChars: 3200,
      perFileMaxChars: 1800,
      query: "帮我分析一下 PPT 第 18 页里的净利润公式",
    });
    assert.equal(slidePack.selectedPaths[0], "annual_deck.pptx");
    assert.ok(slidePack.totalChars <= 3200);
    assert.match(slidePack.packText, /第 18 页/);
    assert.match(slidePack.packText, /PROFIT_FORMULA_V2/);
    assert.equal(slidePack.truncated, true);

    // Test B: Code file query ranks calc_profit.js #1 above PPTX and slices the matching window deep in the file
    const codePack = buildContextPack(workDir, {
      maxChars: 3200,
      perFileMaxChars: 1600,
      query: "fix calc_profit.js computeTaxRounding taxRate rounding",
    });
    assert.equal(codePack.selectedPaths[0], "src/calc_profit.js");
    assert.ok(codePack.totalChars <= 3200);
    assert.match(codePack.packText, /TARGET_TAX_ROUNDING_FIX/);
    assert.match(codePack.packText, /computeTaxRounding/);

    // Test C: getAutoContextForTurn for Foreign Brain deterministically returns 0-quota query-sliced context (docs + code)
    const mgr = new ContextPackManager();
    const foreignCtx = mgr.getAutoContextForTurn({
      conversationId: "conv-foreign",
      workDir,
      isForeignBrain: true,
      isIncrementalDomestic: false,
      query: "检查 calc_profit.js 里的 taxRate 舍入逻辑和第18页净利润公式",
    });
    assert.match(foreignCtx, /项目资料包（本地 0 额度提取/);
    assert.match(foreignCtx, /TARGET_TAX_ROUNDING_FIX/);
    assert.match(foreignCtx, /PROFIT_FORMULA_V2/);
    assert.ok(foreignCtx.length <= 12_500);

    // Incremental domestic turn still skips redundant re-injection
    const incDomestic = mgr.getAutoContextForTurn({
      conversationId: "conv-dom",
      workDir,
      isForeignBrain: false,
      isIncrementalDomestic: true,
      query: "继续改一下",
    });
    assert.equal(incDomestic, "");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
