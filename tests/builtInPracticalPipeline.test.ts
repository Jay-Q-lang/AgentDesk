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
import { ModeratorEngine } from "../server/moderator.ts";
import { LeadOrchestrator } from "../server/orchestrator.ts";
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

test("Invisible built-in folder parser feeds PPTX to foreign Gemini at 0 attachment quota, and auto-condenses large PPTX via Doubao 1-shot brief", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-invisible-pack-"));
  const expDir = path.join(dir, "exp-folder");
  fs.mkdirSync(expDir, { recursive: true });

  // 1. Normal-sized PPTX: directly extracted locally (0 AI calls, 0 attachment uploads)
  fs.writeFileSync(path.join(expDir, "实验指导书.pptx"), createRealExperimentPptx());
  fs.writeFileSync(path.join(expDir, "benchmark.mjs"), "console.log('QPS=158400');\n", "utf8");

  let geminiPrompts: string[] = [];
  let doubaoSilentCalls = 0;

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
      run: async ({ prompt, onEvent }) => {
        if (prompt.includes("1 发简报")) {
          doubaoSilentCalls += 1;
          onEvent({
            type: "done",
            finalText:
              "## 超浓缩实验简报\n- 核心任务：运行 benchmark.mjs 测分段锁哈希表（目标 QPS >= 120000）\n- 交付要求：必须插真实终端截图与图表进 .docx，缺图扣 40 分。",
          });
          return;
        }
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

    // Direct 0-quota PPTX extraction fed invisibly to Gemini
    const r1 = await chat.sendUserMessage(conv.id, { text: "@gemini 帮我看下文件夹PPT要求做什么" });
    await r1.done;
    assert.equal(doubaoSilentCalls, 0);
    assert.equal(geminiPrompts.length, 1);
    assert.match(geminiPrompts[0], /实验三：高并发哈希表吞吐量实测实验/);
    assert.match(geminiPrompts[0], /分段锁哈希表/);
    assert.match(geminiPrompts[0], /评分细则：缺少真实截图扣 40 分/);

    // 2. Large PPTX (>5500 chars): automatically condensed ONCE via Doubao 1-shot brief and cached by mtime!
    const largePadding = "附录扩展实验数据说明与详细步骤要求。".repeat(360);
    const largePptPath = path.join(expDir, "实验指导书.pptx");
    fs.writeFileSync(largePptPath, createRealExperimentPptx(largePadding));
    // Bump mtime explicitly so signature updates deterministically
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(largePptPath, future, future);

    const r2 = await chat.sendUserMessage(conv.id, { text: "@gemini 现在给出实验报告提纲" });
    await r2.done;
    assert.equal(doubaoSilentCalls, 1, "Doubao should condense large PPTX once");
    assert.match(geminiPrompts[1], /预浓缩高密度简报/);
    assert.match(geminiPrompts[1], /超浓缩实验简报/);

    // Second query to Gemini on unchanged files hits cache (0 extra Doubao calls!)
    const r3 = await chat.sendUserMessage(conv.id, { text: "@gemini 还有什么注意事项？" });
    await r3.done;
    assert.equal(doubaoSilentCalls, 1, "Cached brief reused without calling Doubao again");
  } finally {
    bus.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Captain single-worker pipeline auto-rejects placeholder report at 0 quota, reworks with real screenshots into .docx, and passes verification", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-e2e-exp-report-"));
  const expDir = path.join(dir, "lab-project");
  fs.mkdirSync(expDir, { recursive: true });

  // Seed real experiment folder: PPTX + runnable JS benchmark + HTML chart
  fs.writeFileSync(path.join(expDir, "实验指导.pptx"), createRealExperimentPptx());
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

  let wbTurn = 0;
  let captainSawPpt = false;
  const browser = findHeadlessBrowser();
  assert.ok(browser, "Microsoft Edge headless binary must exist on this Windows machine");

  const adapters: Partial<Record<AgentId, CliAdapter>> = {
    gemini: {
      id: "gemini",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ prompt, onEvent }) => {
        if (prompt.includes("plan-json")) {
          if (prompt.includes("实验三：高并发哈希表吞吐量实测实验")) {
            captainSawPpt = true;
          }
          // Captain Gemini reads the locally parsed PPTX and dispatches ONLY 1 worker (workbuddy)!
          onEvent({
            type: "done",
            finalText:
              "已读取文件夹内的 PPT 指导书，派 WorkBuddy 单兵跑实测、截真图并生成 Word 实验报告。\n```plan-json\n" +
              JSON.stringify({
                intent: "work",
                reason: "单兵完成实验运行、真实截图与 Word 报告装配最省额度",
                subtasks: [
                  {
                    agentId: "workbuddy",
                    role: "executor",
                    capability: "work_chat",
                    title: "运行实验并生成带真实截图的实验报告.docx",
                    instructions: "运行 benchmark.mjs，截取终端与 chart.html 真实图片，编译 实验报告.docx",
                    ownedPaths: ["实验报告.md", "实验报告.docx"],
                  },
                ],
              }) +
              "\n```",
          });
          return;
        }
        if (prompt.includes("verdict-json")) {
          // Even if Captain tries to approve on round 1, the 0-quota hard deliverable gate must force rework!
          onEvent({
            type: "done",
            finalText:
              "已完成核对。\n```verdict-json\n" +
              JSON.stringify({
                summary: "实验报告已对照 PPT 评分细则核验完成",
                lockedItems: ["实验报告.docx"],
                reworkItems: [],
              }) +
              "\n```",
          });
        }
      },
    },
    workbuddy: {
      id: "workbuddy",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ cwd, prompt, onEvent }) => {
        wbTurn += 1;
        // Verify worker prompt invisibly includes the built-in AgentDesk toolkit CLI hint!
        assert.match(prompt, /agentdesk-tools\.mjs/);

        const mdPath = path.join(cwd, "实验报告.md");
        const docxPath = path.join(cwd, "实验报告.docx");

        if (wbTurn === 1) {
          // Round 1: Simulate lazy AI writing a fake placeholder instead of real screenshots!
          fs.writeFileSync(
            mdPath,
            "# 实验三：高并发哈希表实验报告\n\n实验结果 QPS=164,280。\n\n[此处请自行插入实验截图]\n",
            "utf8"
          );
          onEvent({ type: "done", finalText: "初版报告已写好。" });
          return;
        }

        // Round 2 (auto-reworked by 0-quota hard gate!): capture REAL screenshots & compile REAL .docx!
        assert.match(prompt, /反占位符硬检/);
        const cmdPng = path.join(cwd, "run-output.png");
        const chartPng = path.join(cwd, "chart-view.png");

        const c1 = await captureCommandScreenshot({
          cwd,
          command: "node benchmark.mjs",
          outPath: cmdPng,
          title: "benchmark.mjs 实测输出",
        });
        assert.equal(c1.ok, true);

        const c2 = await captureWebScreenshot({
          target: path.join(cwd, "chart.html"),
          outPath: chartPng,
          width: 1000,
          height: 600,
          waitMs: 300,
        });
        assert.equal(c2.ok, true);

        fs.writeFileSync(
          mdPath,
          [
            "# 实验三：高并发哈希表吞吐量实验报告",
            "",
            "## 一、实验目的与环境",
            "依据 PPT 指导书要求，验证分段锁哈希表在 8 线程并发下的吞吐量表现（目标 QPS >= 120,000）。",
            "",
            "## 二、实测数据对比",
            "| 方案 | 实测 QPS | 是否达标 |",
            "| --- | --- | --- |",
            "| 全局互斥锁 | 58,000 | 否 |",
            "| **分段锁哈希表** | **164,280** | **达标** |",
            "",
            "## 三、真实实验运行截图",
            "![benchmark.mjs 终端真实运行输出](run-output.png)",
            "",
            "![吞吐量对比柱状图](chart-view.png)",
            "",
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
        onEvent({ type: "done", finalText: "已补齐真实终端与图表截图并编译 实验报告.docx。" });
      },
    },
  };

  const cfgPath = path.join(dir, "config.json");
  const cfg = loadConfig(cfgPath);
  cfg.browserBridgeEnabled = true;
  cfg.agents.gemini.locked = false;
  const gate = new PowerGate(cfgPath, cfg);
  gate.setPower("gemini", "on");
  gate.setPower("workbuddy", "on");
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
  const moderator = new ModeratorEngine({ db, powerGate: gate, events: bus, chatEngine: chat });
  const orch = new LeadOrchestrator({ db, powerGate: gate, events: bus, chatEngine: chat, moderator });

  try {
    const conv = db.createConversation({ title: "实验三报告任务", workDir: expDir });
    const run = await orch.start(conv.id, {
      facilitatorId: "gemini",
      goal: "读文件夹的PPT了解要求，跑实验并在实验报告里插入真实的实验截图输出 Word",
      requireApproval: false,
    });

    assert.equal(captainSawPpt, true, "Foreign Captain Gemini must see locally parsed PPTX content");
    assert.equal(wbTurn, 2, "0-quota hard gate must catch round-1 placeholder and auto-rework to round 2");
    assert.equal(run.phase, "concluded");
    assert.equal(run.round, 2);

    // Verify final Word .docx exists in folder with 2 real embedded PNG screenshots!
    const finalDocx = path.join(expDir, "实验报告.docx");
    const finalMd = path.join(expDir, "实验报告.md");
    assert.equal(fs.existsSync(finalDocx), true);
    const check = verifyDeliverable({ markdownPath: finalMd, docxPath: finalDocx });
    assert.equal(check.ok, true);
    assert.equal(check.verifiedImageCount, 2);
    assert.equal(check.docxValid, true);

    const zip = new ZipReader(fs.readFileSync(finalDocx));
    assert.equal(zip.has("word/media/image1.png"), true);
    assert.equal(zip.has("word/media/image2.png"), true);
  } finally {
    bus.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Project verifyCommand gate persists verifyGate on subtask and forces auto-rework on FAIL until PASS", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-e2e-verify-gate-"));
  const projDir = path.join(dir, "calc-proj");
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, "calc.js"), "module.exports = (x) => x;\n", "utf8");
  fs.writeFileSync(
    path.join(projDir, "test_calc.js"),
    `const calc = require("./calc.js");\nif (calc(100) !== 92) { console.error("expected 92 got " + calc(100)); process.exit(1); }\nconsole.log("PASS 92");\n`,
    "utf8"
  );

  let workerCalls = 0;
  let workerSawVerifyHint = false;
  const adapters: Partial<Record<AgentId, CliAdapter>> = {
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ cwd, prompt, onEvent }) => {
        if (prompt.includes("plan-json")) {
          onEvent({
            type: "done",
            finalText:
              "派豆包修 calc.js。\n```plan-json\n" +
              JSON.stringify({
                intent: "work",
                reason: "修复计算逻辑",
                subtasks: [
                  {
                    agentId: "doubao",
                    role: "executor",
                    capability: "work_chat",
                    title: "修复 calc.js",
                    instructions: "把 8% 抽成算进去",
                    ownedPaths: ["calc.js"],
                  },
                ],
              }) +
              "\n```",
          });
          return;
        }
        if (prompt.includes("verdict-json")) {
          // Even if Captain approves round 1, failing verifyCommand must force round 2!
          onEvent({
            type: "done",
            finalText:
              "已复核。\n```verdict-json\n" +
              JSON.stringify({ summary: "验收完成", lockedItems: ["修复 calc.js"], reworkItems: [] }) +
              "\n```",
          });
          return;
        }
        workerCalls += 1;
        if (prompt.includes("node test_calc.js")) workerSawVerifyHint = true;
        if (workerCalls === 1) {
          // Round 1 leaves bug unfixed
          fs.writeFileSync(path.join(cwd, "calc.js"), "module.exports = (x) => x - 1;\n", "utf8");
          onEvent({ type: "done", finalText: "第一版改好了" });
        } else {
          // Round 2 fixes bug properly after automatic verify gate rejection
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
  const moderator = new ModeratorEngine({ db, powerGate: gate, events: bus, chatEngine: chat });
  const orch = new LeadOrchestrator({ db, powerGate: gate, events: bus, chatEngine: chat, moderator });

  try {
    const proj = db.createProject({ name: "核算项目", workDir: projDir, verifyCommand: "node test_calc.js" });
    const conv = db.createConversation({ title: "核算修复", workDir: projDir, projectId: proj.id });
    const run = await orch.start(conv.id, {
      facilitatorId: "doubao",
      goal: "修好 calc.js",
      requireApproval: false,
    });

    assert.equal(workerSawVerifyHint, true, "Worker prompt should include project verifyCommand hint");
    assert.equal(workerCalls, 2, "Failing project verifyCommand must force round 2 rework even if Captain approves");
    assert.equal(run.phase, "concluded");
    assert.equal(run.round, 2);
    assert.equal(run.subtasks[0]?.verifyGate?.command, "node test_calc.js");
    assert.equal(run.subtasks[0]?.verifyGate?.ok, true);
    assert.equal(run.subtasks[0]?.verifyGate?.exitCode, 0);
  } finally {
    bus.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
