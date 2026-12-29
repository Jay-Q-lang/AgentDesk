import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ChatEngine } from "../server/chatEngine.ts";
import { loadConfig } from "../server/config.ts";
import { ContextPackManager } from "../server/contextPack.ts";
import { HubDb } from "../server/db.ts";
import {
  buildDocxFromMarkdown,
  captureCommandScreenshot,
  captureWebScreenshot,
  findHeadlessBrowser,
  verifyDeliverable,
} from "../server/deliverableTools.ts";
import { EventBus } from "../server/events.ts";
import { PowerGate } from "../server/powerGate.ts";
import { createZipBuffer, ZipReader } from "../server/zipUtil.ts";
import type { CliAdapter } from "../server/adapters/types.ts";
import type { AgentId } from "../server/types.ts";

function createRealExperimentPptx(extraPaddingText = ""): Buffer {
  const slide1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:txBody>
      <a:p><a:r><a:t>实验三：高并发哈希表吞吐量实测实验</a:t></a:r></a:p>
      <a:p><a:r><a:t>1. 运行目录中的 benchmark.mjs 获取真实 QPS 数据</a:t></a:r></a:p>
      <a:p><a:r><a:t>2. 必须在 Word 实验报告中插入真实终端运行截图与图表截图，严禁留空白占位符</a:t></a:r></a:p>
    </p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:sld>`;

  const slide2Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:graphicFrame><a:graphic><a:graphicData>
      <a:tbl>
        <a:tr>
          <a:tc><a:txBody><a:p><a:r><a:t>实验分组</a:t></a:r></a:p></a:txBody></a:tc>
          <a:tc><a:txBody><a:p><a:r><a:t>目标指标</a:t></a:r></a:p></a:txBody></a:tc>
        </a:tr>
        <a:tr>
          <a:tc><a:txBody><a:p><a:r><a:t>分段锁哈希表</a:t></a:r></a:p></a:txBody></a:tc>
          <a:tc><a:txBody><a:p><a:r><a:t>QPS &gt;= 120000</a:t></a:r></a:p></a:txBody></a:tc>
        </a:tr>
      </a:tbl>
    </a:graphicData></a:graphic></p:graphicFrame>
    ${extraPaddingText ? `<p:sp><p:txBody><a:p><a:r><a:t>${extraPaddingText}</a:t></a:r></a:p></p:txBody></p:sp>` : ""}
  </p:spTree></p:cSld>
</p:sld>`;

  const notes1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:txBody><a:p><a:r><a:t>评分细则：缺少真实截图扣 40 分，交付格式必须为 .docx。</a:t></a:r></a:p></p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:notes>`;

  return createZipBuffer([
    { name: "ppt/slides/slide1.xml", data: slide1Xml },
    { name: "ppt/slides/slide2.xml", data: slide2Xml },
    { name: "ppt/notesSlides/notesSlide1.xml", data: notes1Xml },
  ]);
}

test("Zero-quota local PPTX parser feeds foreign Gemini directly without silent domestic pre-condensation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-invisible-pack-"));
  const expDir = path.join(dir, "exp-folder");
  fs.mkdirSync(expDir, { recursive: true });

  fs.writeFileSync(path.join(expDir, "实验指导书.pptx"), createRealExperimentPptx());
  fs.writeFileSync(path.join(expDir, "benchmark.mjs"), "console.log('QPS=158400');\n", "utf8");

  const geminiPrompts: string[] = [];
  let doubaoCalls = 0;

  const adapters: Partial<Record<AgentId, CliAdapter>> = {
    gemini: {
      id: "gemini",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ prompt, onEvent }) => {
        geminiPrompts.push(prompt);
        onEvent({ type: "done", finalText: "我已读到 PPT 里的分段锁哈希表要求与评分细则！" });
      },
    },
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ onEvent }) => {
        doubaoCalls += 1;
        onEvent({ type: "done", finalText: "豆包收到" });
      },
    },
  };

  const cfgPath = path.join(dir, "config.json");
  const cfg = loadConfig(cfgPath);
  cfg.browserBridgeEnabled = true;
  cfg.agents.gemini.locked = false;
  const gate = new PowerGate(cfgPath, cfg);
  gate.setPower("doubao", "on");
  gate.setPower("gemini", "on");
  const db = new HubDb(path.join(dir, "hub.sqlite3"), expDir);
  const bus = new EventBus();
  const contextPacks = new ContextPackManager({ storePath: path.join(dir, "packs.json") });
  const chat = new ChatEngine({
    db,
    powerGate: gate,
    events: bus,
    uploadsRoot: path.join(dir, "uploads"),
    runsDir: path.join(dir, "runs"),
    adapterResolver: (id) => adapters[id] ?? null,
    contextPacks,
  });

  try {
    const conv = db.createConversation({ title: "哈希表实验", workDir: expDir });

    const r1 = await chat.sendUserMessage(conv.id, {
      text: "帮我看下文件夹PPT要求做什么",
      targetAgentId: "gemini",
    });
    await r1.done;
    assert.equal(doubaoCalls, 0, "Foreign brain consultation must NEVER silently invoke domestic CLI");
    assert.equal(geminiPrompts.length, 1);
    assert.match(geminiPrompts[0], /实验三：高并发哈希表吞吐量实测实验/);
    assert.match(geminiPrompts[0], /分段锁哈希表/);
    assert.match(geminiPrompts[0], /评分细则：缺少真实截图扣 40 分/);
  } finally {
    bus.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Built-in practical evidence toolkit captures real screenshots, compiles .docx, and passes deliverable verification", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-e2e-exp-report-"));
  const expDir = path.join(dir, "lab-project");
  fs.mkdirSync(expDir, { recursive: true });

  fs.writeFileSync(
    path.join(expDir, "benchmark.mjs"),
    `console.log("SegmentedHashMap Benchmark: 8 threads -> QPS = 164,280 (PASS >= 120,000)");\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(expDir, "chart.html"),
    `<!doctype html><html><body style="background:#0f172a;color:#f8fafc;padding:32px;font-family:sans-serif">
      <h2>分段锁哈希表吞吐量实测</h2>
      <div style="display:flex;gap:24px;align-items:flex-end;height:200px">
        <div style="width:120px;height:90px;background:#64748b;padding:8px">全局锁 58k</div>
        <div style="width:120px;height:185px;background:#10b981;padding:8px">分段锁 164k</div>
      </div>
    </body></html>`,
    "utf8"
  );

  const browser = findHeadlessBrowser();
  assert.ok(browser, "Microsoft Edge headless binary must exist on this Windows machine");

  try {
    const cmdPng = path.join(expDir, "run-output.png");
    const chartPng = path.join(expDir, "chart-view.png");

    const c1 = await captureCommandScreenshot({
      cwd: expDir,
      command: "node benchmark.mjs",
      outPath: cmdPng,
      title: "benchmark.mjs 实测输出",
    });
    assert.equal(c1.ok, true);

    const c2 = await captureWebScreenshot({
      target: path.join(expDir, "chart.html"),
      outPath: chartPng,
      width: 1000,
      height: 600,
      waitMs: 300,
    });
    assert.equal(c2.ok, true);

    const mdPath = path.join(expDir, "实验报告.md");
    const docxPath = path.join(expDir, "实验报告.docx");
    fs.writeFileSync(
      mdPath,
      [
        "# 实验三：高并发哈希表吞吐量实验报告",
        "",
        "## 一、实测数据对比",
        "| 方案 | 实测 QPS | 是否达标 |",
        "| --- | --- | --- |",
        "| 全局互斥锁 | 58,000 | 否 |",
        "| **分段锁哈希表** | **164,280** | **达标** |",
        "",
        "## 二、真实实验运行截图",
        "![benchmark.mjs 终端真实运行输出](run-output.png)",
        "",
        "![吞吐量对比柱状图](chart-view.png)",
      ].join("\n"),
      "utf8"
    );

    const built = buildDocxFromMarkdown({
      markdownPath: mdPath,
      outPath: docxPath,
      title: "实验三：高并发哈希表吞吐量实验报告",
      subtitle: "自动实测取证与成稿",
    });
    assert.equal(built.ok, true);

    const check = verifyDeliverable({ markdownPath: mdPath, docxPath });
    assert.equal(check.ok, true);
    assert.equal(check.verifiedImageCount, 2);
    assert.equal(check.docxValid, true);

    const zip = new ZipReader(fs.readFileSync(docxPath));
    assert.equal(zip.has("word/media/image1.png"), true);
    assert.equal(zip.has("word/media/image2.png"), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Single-worker ChatEngine runs project verifyCommand automatically after edits (FAIL -> user fix -> PASS)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-e2e-verify-gate-"));
  const projDir = path.join(dir, "calc-proj");
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, "calc.js"), "module.exports = (x) => x;\n", "utf8");
  fs.writeFileSync(
    path.join(projDir, "test_calc.js"),
    `const calc = require("./calc.js");\nif (calc(100) !== 92) { console.error("expected 92 got " + calc(100)); process.exit(1); }\nconsole.log("PASS 92");\n`,
    "utf8"
  );

  let turn = 0;
  const adapters: Partial<Record<AgentId, CliAdapter>> = {
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ cwd, onEvent }) => {
        turn += 1;
        if (turn === 1) {
          fs.writeFileSync(path.join(cwd, "calc.js"), "module.exports = (x) => x - 1;\n", "utf8");
          onEvent({ type: "done", finalText: "第一版改好了" });
        } else {
          fs.writeFileSync(path.join(cwd, "calc.js"), "module.exports = (x) => Math.round(x * 0.92);\n", "utf8");
          onEvent({ type: "done", finalText: "已按 8% 抽成修好并自测通过" });
        }
      },
    },
  };

  const cfgPath = path.join(dir, "config.json");
  const cfg = loadConfig(cfgPath);
  const gate = new PowerGate(cfgPath, cfg);
  gate.setPower("doubao", "on");
  const db = new HubDb(path.join(dir, "hub.sqlite3"), projDir);
  const bus = new EventBus();
  const chat = new ChatEngine({
    db,
    powerGate: gate,
    events: bus,
    uploadsRoot: path.join(dir, "uploads"),
    runsDir: path.join(dir, "runs"),
    adapterResolver: (id) => adapters[id] ?? null,
  });

  try {
    const proj = db.createProject({ name: "核算项目", workDir: projDir, verifyCommand: "node test_calc.js" });
    const conv = db.createConversation({ title: "核算修复", workDir: projDir, projectId: proj.id, primaryWorker: "doubao" });

    const r1 = await chat.sendUserMessage(conv.id, { text: "修好 calc.js" });
    const [m1] = await r1.done;
    assert.ok(m1.verifyGate);
    assert.equal(m1.verifyGate.command, "node test_calc.js");
    assert.equal(m1.verifyGate.passed, false);
    assert.equal(m1.verifyGate.exitCode, 1);
    assert.match(m1.verifyGate.output, /expected 92/);

    const r2 = await chat.sendUserMessage(conv.id, { text: "按门禁报错修好它" });
    const [m2] = await r2.done;
    assert.ok(m2.verifyGate);
    assert.equal(m2.verifyGate.passed, true);
    assert.equal(m2.verifyGate.exitCode, 0);
    assert.match(m2.verifyGate.output, /PASS 92/);
  } finally {
    bus.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
