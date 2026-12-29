import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import { createZipBuffer } from "../server/zipUtil.ts";
import { buildDocxFromMarkdown } from "../server/deliverableTools.ts";
import { buildOfficePreview, readDocxMediaEntry } from "../server/officePreview.ts";
import { inspectSingleUploadedFile, parseUploadedAttachments } from "../server/contextPack.ts";

function buildValidPng(width = 64, height = 40): Buffer {
  // Build a real, non-blank 8-bit RGB PNG so deliverableTools.buildDocxFromMarkdown accepts it too
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const makeChunk = (type: string, data: Buffer): Buffer => {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcInput = Buffer.concat([typeBuf, data]);
    // CRC32
    let c = 0xffffffff;
    for (let i = 0; i < crcInput.length; i += 1) {
      c ^= crcInput[i];
      for (let k = 0; k < 8; k += 1) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
    }
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rawRows = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 3);
    rawRows[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const idx = rowStart + 1 + x * 3;
      rawRows[idx] = (x * 4) & 0xff;
      rawRows[idx + 1] = (y * 6) & 0xff;
      rawRows[idx + 2] = ((x + y) * 3) & 0xff;
    }
  }
  const idat = zlib.deflateSync(rawRows);
  return Buffer.concat([signature, makeChunk("IHDR", ihdr), makeChunk("IDAT", idat), makeChunk("IEND", Buffer.alloc(0))]);
}

function buildDocxWithInlineAndGalleryImages(): { inlineDocx: Buffer; galleryOnlyDocx: Buffer; pngBytes: Buffer; jpgBytes: Buffer } {
  const pngBytes = buildValidPng(64, 40);
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>实验报告</w:t></w:r></w:p>
    <w:p><w:r><w:t>第一段：运行前状态</w:t></w:r></w:p>
    <w:p><w:r><w:drawing><a:blip r:embed="rIdImg1"/></w:drawing></w:r></w:p>
    <w:p><w:r><w:t>第二段：结论分析</w:t></w:r></w:p>
  </w:body>
</w:document>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/screen shot 1.png"/>
</Relationships>`;

  const inlineDocx = createZipBuffer([
    { name: "word/document.xml", data: docXml },
    { name: "word/_rels/document.xml.rels", data: relsXml },
    { name: "word/media/screen shot 1.png", data: pngBytes, compress: false },
    { name: "word/media/extra.jpg", data: jpgBytes, compress: false },
    { name: "word/media/ignored.svg", data: "<svg></svg>" },
  ]);

  const noAnchorXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>无内联锚点的文档</w:t></w:r></w:p>
  </w:body>
</w:document>`;

  const galleryOnlyDocx = createZipBuffer([
    { name: "word/document.xml", data: noAnchorXml },
    { name: "word/media/fig1.png", data: pngBytes, compress: false },
  ]);

  return { inlineDocx, galleryOnlyDocx, pngBytes, jpgBytes };
}

function buildMinimalPptx(): Buffer {
  const slide1 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody>
    <a:p><a:r><a:t>季度经营复盘</a:t></a:r></a:p>
    <a:p><a:r><a:t>毛利率同比提升 4.2%</a:t></a:r></a:p>
  </p:txBody></p:sp></p:spTree></p:cSld>
</p:sld>`;
  return createZipBuffer([{ name: "ppt/slides/slide1.xml", data: slide1 }]);
}

function buildMinimalXlsx(): Buffer {
  const sheet1 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>科目</t></is></c><c r="B1" t="inlineStr"><is><t>金额</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>营收</t></is></c><c r="B2"><v>9800</v></c></row>
  </sheetData>
</worksheet>`;
  return createZipBuffer([{ name: "xl/worksheets/sheet1.xml", data: sheet1 }]);
}

test("buildOfficePreview injects inline .docx images at exact paragraph positions, appends gallery fallback, and previews .pptx/.xlsx", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-office-preview-"));
  try {
    const { inlineDocx, galleryOnlyDocx, pngBytes, jpgBytes } = buildDocxWithInlineAndGalleryImages();
    const inlinePath = path.join(dir, "report.docx");
    const galleryPath = path.join(dir, "gallery.docx");
    const pptxPath = path.join(dir, "deck.pptx");
    const xlsxPath = path.join(dir, "budget.xlsx");
    const txtPath = path.join(dir, "plain.txt");

    fs.writeFileSync(inlinePath, inlineDocx);
    fs.writeFileSync(galleryPath, galleryOnlyDocx);
    fs.writeFileSync(pptxPath, buildMinimalPptx());
    fs.writeFileSync(xlsxPath, buildMinimalXlsx());
    fs.writeFileSync(txtPath, "not office", "utf8");

    // 1. Inline image at paragraph position + unreferenced valid image in appended gallery (svg excluded)
    const preview = buildOfficePreview("art/123", inlinePath);
    assert.equal(preview.kind, "docx");
    assert.equal(preview.name, "report.docx");
    assert.equal(preview.mediaCount, 2, "only png and jpg count; svg must be excluded");
    assert.equal(preview.truncated, false);

    const expectedInlineTag = "![图片](/api/artifacts/art%2F123/media/screen%20shot%201.png)";
    const expectedGalleryTag = "![图片](/api/artifacts/art%2F123/media/extra.jpg)";
    const idxP1 = preview.markdown.indexOf("第一段：运行前状态");
    const idxImg = preview.markdown.indexOf(expectedInlineTag);
    const idxP2 = preview.markdown.indexOf("第二段：结论分析");
    const idxGallery = preview.markdown.indexOf(expectedGalleryTag);
    assert.ok(idxP1 >= 0 && idxImg > idxP1 && idxP2 > idxImg, "inline image must appear between paragraph 1 and paragraph 2");
    assert.ok(idxGallery > idxP2, "unanchored image must appear in appended gallery");

    // 2. Gallery-only docx
    const galleryPreview = buildOfficePreview("art-g", galleryPath);
    assert.equal(galleryPreview.mediaCount, 1);
    assert.match(galleryPreview.markdown, /!\[图片\]\(\/api\/artifacts\/art-g\/media\/fig1\.png\)/);

    // 3. Real buildDocxFromMarkdown roundtrip
    const shotPath = path.join(dir, "shot.png");
    fs.writeFileSync(shotPath, pngBytes);
    const compiledPath = path.join(dir, "compiled.docx");
    const compiled = buildDocxFromMarkdown({
      markdown: "# 交付文档\n\n前置说明\n\n![运行截图](shot.png)\n\n后续总结",
      baseDir: dir,
      outPath: compiledPath,
    });
    assert.equal(compiled.ok, true);
    const compiledPreview = buildOfficePreview("art-compiled", compiledPath);
    assert.equal(compiledPreview.mediaCount, 1);
    const iBefore = compiledPreview.markdown.indexOf("前置说明");
    const iShot = compiledPreview.markdown.indexOf("![图片](/api/artifacts/art-compiled/media/image1.png)");
    const iAfter = compiledPreview.markdown.indexOf("后续总结");
    assert.ok(iBefore >= 0 && iShot > iBefore && iAfter > iShot);

    // 4. PPTX & XLSX
    const pptxPreview = buildOfficePreview("art-p", pptxPath);
    assert.equal(pptxPreview.kind, "pptx");
    assert.equal(pptxPreview.mediaCount, 0);
    assert.match(pptxPreview.markdown, /季度经营复盘/);

    const xlsxPreview = buildOfficePreview("art-x", xlsxPath);
    assert.equal(xlsxPreview.kind, "xlsx");
    assert.equal(xlsxPreview.mediaCount, 0);
    assert.match(xlsxPreview.markdown, /\| 营收 \| 9800 \|/);

    // 5. Unsupported format throws cleanly
    assert.throws(() => buildOfficePreview("art-t", txtPath), /不支持的 Office 预览格式/);

    // 6. readDocxMediaEntry reads valid images in memory & strictly rejects traversal / non-image extensions
    const readPng = readDocxMediaEntry(inlinePath, "screen shot 1.png");
    assert.ok(readPng);
    assert.equal(readPng?.mime, "image/png");
    assert.deepEqual(readPng?.buffer, pngBytes);

    const readJpg = readDocxMediaEntry(inlinePath, "extra.jpg");
    assert.ok(readJpg);
    assert.equal(readJpg?.mime, "image/jpeg");
    assert.deepEqual(readJpg?.buffer, jpgBytes);

    // Traversal & extension attacks must ALL return null
    for (const badName of [
      "../document.xml",
      "..\\document.xml",
      "../../etc/passwd",
      "sub/image1.png",
      "sub\\image1.png",
      "..",
      ".",
      "",
      "ignored.svg",
      "document.xml",
      "evil.html",
      "image1.png\0.txt",
      "missing.png",
    ]) {
      assert.equal(readDocxMediaEntry(inlinePath, badName), null, `must reject unsafe mediaName: ${JSON.stringify(badName)}`);
    }
    assert.equal(readDocxMediaEntry(pptxPath, "image1.png"), null, "must reject non-docx file");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("inspectSingleUploadedFile (mtime-cached) and parseUploadedAttachments handle docs, budgets, and foreign vs domestic images", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-attach-test-"));
  try {
    const pptxPath = path.join(dir, "review.pptx");
    const txtPath = path.join(dir, "notes.txt");
    const imgPath = path.join(dir, "ui.png");

    fs.writeFileSync(pptxPath, buildMinimalPptx());
    fs.writeFileSync(txtPath, "第一版笔记内容", "utf8");
    fs.writeFileSync(imgPath, buildValidPng(64, 40));

    // 1. inspectSingleUploadedFile parses docs & updates when file mtime/content changes
    const meta1 = inspectSingleUploadedFile(txtPath);
    assert.equal(meta1.parsed, true);
    assert.equal(meta1.kind, "text");
    assert.equal(meta1.chars, "第一版笔记内容".length);
    assert.equal("content" in meta1, false);

    // Update file content & bump mtime explicitly
    fs.writeFileSync(txtPath, "第二版更长的笔记内容，验证 mtime 缓存失效", "utf8");
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(txtPath, future, future);
    const meta2 = inspectSingleUploadedFile(txtPath);
    assert.equal(meta2.parsed, true);
    assert.ok(meta2.chars > meta1.chars, "cache must invalidate on mtime/size change");

    const imgMeta = inspectSingleUploadedFile(imgPath);
    assert.equal(imgMeta.kind, "image");
    assert.equal(imgMeta.parsed, false);
    assert.equal(imgMeta.chars, 0);

    // 2. parseUploadedAttachments for Foreign Brain
    const foreign = parseUploadedAttachments([pptxPath, txtPath, imgPath], { isForeignBrain: true });
    assert.equal(foreign.items.length, 3);
    assert.equal(foreign.items[0].parsed, true);
    assert.equal(foreign.items[2].kind, "image");
    assert.equal(foreign.items[2].parsed, false);
    assert.match(foreign.promptSection, /用户本次上传附件内容/);
    assert.match(foreign.promptSection, /毛利率同比提升 4\.2%/);
    assert.match(foreign.promptSection, /第二版更长的笔记内容/);
    assert.match(foreign.promptSection, /网页会话无法直读像素/);

    // 3. parseUploadedAttachments for Domestic Worker lists local path for images
    const domestic = parseUploadedAttachments([imgPath, pptxPath], { isForeignBrain: false });
    assert.match(domestic.promptSection, /本机路径/);
    assert.ok(domestic.promptSection.includes(imgPath));
    assert.equal(domestic.promptSection.includes("网页会话无法直读像素"), false);

    // 4. Budget enforcement (perFileMaxChars & totalMaxChars)
    const bigTxt = path.join(dir, "big.txt");
    fs.writeFileSync(bigTxt, "A".repeat(4000) + "\n" + "B".repeat(4000), "utf8");
    const budgeted = parseUploadedAttachments([bigTxt, pptxPath], {
      isForeignBrain: true,
      totalMaxChars: 900,
      perFileMaxChars: 500,
    });
    assert.ok(budgeted.promptSection.length <= 900, `expected <= 900, got ${budgeted.promptSection.length}`);
    assert.equal(budgeted.items[0].truncated, true);
    assert.ok((budgeted.items[0].content?.length ?? 0) <= 500);

    // 5. Empty attachment list
    const empty = parseUploadedAttachments([]);
    assert.equal(empty.promptSection, "");
    assert.deepEqual(empty.items, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("browser-bridge/background.js removes bridge:checkin and flushes completedResponses cache on WS reconnect", async () => {
  const bgPath = path.resolve("browser-bridge/background.js");
  const manifestPath = path.resolve("browser-bridge/manifest.json");
  const bgSource = fs.readFileSync(bgPath, "utf8");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
    version: string;
    permissions: string[];
    host_permissions: string[];
  };

  // Static audit: obsolete checkin & doubao/trae removed
  assert.equal(bgSource.includes("bridge:checkin"), false, "bridge:checkin must be removed");
  assert.equal(bgSource.includes("runWebCheckinInEdge"), false, "runWebCheckinInEdge must be removed");
  assert.equal(bgSource.includes("setupDoubaoUaRules"), false, "setupDoubaoUaRules must be removed");
  assert.equal(manifest.permissions.includes("declarativeNetRequest"), false);
  assert.equal(manifest.host_permissions.some((h) => h.includes("doubao") || h.includes("trae")), false);

  // Behavioral test in isolated VM with mocked chrome + WebSocket
  const listeners: {
    onMessage?: (msg: unknown, sender: unknown, sendResponse: (v: unknown) => void) => void;
  } = {};
  const sockets: Array<{
    readyState: number;
    sent: Array<Record<string, unknown>>;
    onopen: (() => Promise<void> | void) | null;
    onmessage: ((ev: { data: string }) => void) | null;
    onclose: (() => void) | null;
    onerror: (() => void) | null;
    send: (raw: string) => void;
    close: () => void;
  }> = [];

  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSED = 3;
    readyState = 0;
    sent: Array<Record<string, unknown>> = [];
    onopen: (() => Promise<void> | void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(_url: string) {
      sockets.push(this);
    }
    send(raw: string) {
      this.sent.push(JSON.parse(raw));
    }
    close() {
      this.readyState = 3;
    }
  }

  let fakeNow = 1_000_000;
  class FakeDate extends Date {
    static override now() {
      return fakeNow;
    }
  }

  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  const sandbox = {
    console,
    URL,
    Date: FakeDate,
    WebSocket: FakeWebSocket,
    setTimeout: (fn: (...args: unknown[]) => void, ms?: number) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      pendingTimers.add(t);
      return t;
    },
    clearTimeout: (t: ReturnType<typeof setTimeout>) => {
      clearTimeout(t);
      pendingTimers.delete(t);
    },
    setInterval: (fn: (...args: unknown[]) => void, ms?: number) => {
      const t = setInterval(fn, ms);
      t.unref?.();
      pendingTimers.add(t as unknown as ReturnType<typeof setTimeout>);
      return t;
    },
    clearInterval: (t: ReturnType<typeof setInterval>) => {
      clearInterval(t);
    },
    chrome: {
      runtime: {
        id: "test-ext-id",
        getManifest: () => ({ version: manifest.version }),
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: {
          addListener: (fn: (msg: unknown, sender: unknown, sendResponse: (v: unknown) => void) => void) => {
            listeners.onMessage = fn;
          },
        },
      },
      storage: {
        local: {
          get: async () => ({ serverUrl: "http://127.0.0.1:3220", token: "secret-tok", paused: false }),
          set: async () => {},
        },
        onChanged: { addListener: () => {} },
      },
      alarms: {
        create: () => {},
        onAlarm: { addListener: () => {} },
      },
      tabs: {
        query: async () => [],
        update: async () => {},
        onRemoved: { addListener: () => {} },
        onUpdated: { addListener: () => {} },
        sendMessage: async () => ({ ok: true }),
      },
      action: {
        setBadgeText: () => {},
        setBadgeBackgroundColor: () => {},
      },
    },
  };

  try {
    vm.runInNewContext(bgSource, sandbox);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sockets.length, 1);

    // 1. Open first WS, then simulate disconnect
    const ws1 = sockets[0];
    ws1.readyState = FakeWebSocket.OPEN;
    await ws1.onopen?.();
    assert.equal(ws1.sent[0]?.type, "bridge:hello");

    ws1.readyState = FakeWebSocket.CLOSED;
    ws1.onclose?.();

    // 2. While WS is disconnected, content.js reports updates:
    //    Insert req-old-evict FIRST, then 14 fill entries, then req-done & req-stream (total 17 > cap 16 -> evicts req-old-evict)
    listeners.onMessage?.(
      { type: "bridge:site-message", message: { type: "bridge:complete", id: "req-old-evict", text: "evicted" } },
      { tab: { url: "https://chatgpt.com/" } },
      () => {}
    );
    for (let i = 0; i < 14; i += 1) {
      listeners.onMessage?.(
        { type: "bridge:site-message", message: { type: "bridge:complete", id: `req-fill-${i}`, text: `msg-${i}` } },
        { tab: { url: "https://claude.ai/" } },
        () => {}
      );
    }
    listeners.onMessage?.(
      { type: "bridge:site-message", message: { type: "bridge:chunk", id: "req-done", text: "第一句" } },
      { tab: { url: "https://gemini.google.com/app" } },
      () => {}
    );
    listeners.onMessage?.(
      { type: "bridge:site-message", message: { type: "bridge:complete", id: "req-done", text: "第一句，完整结论！" } },
      { tab: { url: "https://gemini.google.com/app" } },
      () => {}
    );
    listeners.onMessage?.(
      { type: "bridge:site-message", message: { type: "bridge:chunk", id: "req-stream", text: "正在输出中…" } },
      { tab: { url: "https://grok.com/" } },
      () => {}
    );

    listeners.onMessage?.({ type: "bridge:reconnect" }, {}, () => {});
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sockets.length, 2);

    const ws2 = sockets[1];
    ws2.readyState = FakeWebSocket.OPEN;
    await ws2.onopen?.();

    // First message on reconnect MUST be bridge:hello, followed by flushed cached responses (capped at 16)
    assert.equal(ws2.sent[0]?.type, "bridge:hello");
    const flushed = ws2.sent.slice(1);
    assert.equal(flushed.length, 16, `cache must cap at 16 entries, got ${flushed.length}`);
    assert.equal(
      flushed.some((m) => m.id === "req-old-evict"),
      false,
      "oldest entry beyond 16 cap must be evicted"
    );
    assert.ok(
      flushed.some((m) => m.type === "bridge:complete" && m.id === "req-done" && m.text === "第一句，完整结论！" && m.provider === "gemini"),
      "completed response must flush on reconnect"
    );
    assert.ok(
      flushed.some((m) => m.type === "bridge:chunk" && m.id === "req-stream" && m.text === "正在输出中…" && m.provider === "grok"),
      "in-flight stream delta must flush on reconnect"
    );

    // 3. Test mid-stream disconnect where bridge:complete has empty payload.text after cached chunks:
    //    must flush pendingDelta via bridge:chunk BEFORE sending bridge:complete
    ws2.readyState = FakeWebSocket.CLOSED;
    ws2.onclose?.();
    listeners.onMessage?.(
      { type: "bridge:site-message", message: { type: "bridge:chunk", id: "req-delta-complete", text: "续传片段1-" } },
      { tab: { url: "https://gemini.google.com/app" } },
      () => {}
    );
    listeners.onMessage?.(
      { type: "bridge:site-message", message: { type: "bridge:chunk", id: "req-delta-complete", text: "续传片段2" } },
      { tab: { url: "https://gemini.google.com/app" } },
      () => {}
    );
    listeners.onMessage?.(
      { type: "bridge:site-message", message: { type: "bridge:complete", id: "req-delta-complete", text: "" } },
      { tab: { url: "https://gemini.google.com/app" } },
      () => {}
    );
    listeners.onMessage?.({ type: "bridge:reconnect" }, {}, () => {});
    await new Promise((r) => setTimeout(r, 20));
    const wsDelta = sockets[2];
    wsDelta.readyState = FakeWebSocket.OPEN;
    await wsDelta.onopen?.();
    const deltaMsgs = wsDelta.sent.filter((m) => m.id === "req-delta-complete");
    assert.equal(deltaMsgs.length, 2, "must flush bridge:chunk followed by bridge:complete");
    assert.equal(deltaMsgs[0]?.type, "bridge:chunk");
    assert.equal(deltaMsgs[0]?.text, "续传片段1-续传片段2");
    assert.equal(deltaMsgs[1]?.type, "bridge:complete");
    assert.equal(deltaMsgs[1]?.text, "");

    // 4. Test 90s TTL expiration
    wsDelta.readyState = FakeWebSocket.CLOSED;
    wsDelta.onclose?.();
    listeners.onMessage?.(
      { type: "bridge:site-message", message: { type: "bridge:complete", id: "req-ttl", text: "stale answer" } },
      { tab: { url: "https://gemini.google.com/app" } },
      () => {}
    );
    fakeNow += 95_000; // advance past 90s TTL
    listeners.onMessage?.({ type: "bridge:reconnect" }, {}, () => {});
    await new Promise((r) => setTimeout(r, 20));
    const ws3 = sockets[3];
    ws3.readyState = FakeWebSocket.OPEN;
    await ws3.onopen?.();
    assert.equal(
      ws3.sent.some((m) => m.id === "req-ttl"),
      false,
      "entries older than 90s TTL must NOT be flushed"
    );
  } finally {
    for (const t of pendingTimers) {
      clearTimeout(t);
    }
  }
});
