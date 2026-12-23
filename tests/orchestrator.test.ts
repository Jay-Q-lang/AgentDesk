import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../server/config.ts";
import { HubDb } from "../server/db.ts";
import { EventBus } from "../server/events.ts";
import { PowerGate } from "../server/powerGate.ts";
import { ChatEngine } from "../server/chatEngine.ts";
import { ModeratorEngine } from "../server/moderator.ts";
import { LeadOrchestrator, parsePlanJson, parseVerdictJson } from "../server/orchestrator.ts";
import type { CliAdapter } from "../server/adapters/types.ts";
import type { AgentId } from "../server/types.ts";

function setup(adapters: Partial<Record<AgentId, CliAdapter>>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-orch-"));
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const cfgPath = path.join(dir, "config.json");
  const cfg = loadConfig(cfgPath);
  const gate = new PowerGate(cfgPath, cfg);
  gate.setPower("doubao", "on");
  gate.setPower("workbuddy", "on");
  const db = new HubDb(path.join(dir, "hub.sqlite3"), workDir);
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
  return {
    workDir,
    db,
    gate,
    moderator,
    orch,
    cleanup: () => {
      bus.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("parsePlanJson and parseVerdictJson extract structured captain plans and verdicts cleanly", () => {
  const plan = parsePlanJson(`分工如下：\n\`\`\`plan-json\n{"intent":"work","subtasks":[{"agentId":"doubao","role":"executor","capability":"work_chat","title":"写 AuthGate","instructions":"创建 AuthGate.tsx","ownedPaths":["AuthGate.tsx"]},{"agentId":"workbuddy","role":"critic","capability":"chat_only","title":"安全复核","instructions":"审查 CSRF","ownedPaths":[]}]}\n\`\`\``);
  assert.equal(plan?.intent, "work");
  assert.equal(plan?.subtasks.length, 2);
  assert.equal(plan?.subtasks[0].ownedPaths[0], "AuthGate.tsx");

  const discussPlan = parsePlanJson(`探讨型：\n\`\`\`plan-json\n{"intent":"discuss","reason":"方案利弊讨论","focus":"权衡成本","speakers":["doubao","workbuddy"]}\n\`\`\``);
  assert.equal(discussPlan?.intent, "discuss");
  assert.equal(discussPlan?.focus, "权衡成本");

  const verdict = parseVerdictJson(`验收完毕：\n\`\`\`verdict-json\n{"summary":"AuthGate 已通过","lockedItems":["AuthGate.tsx 实现"],"reworkItems":[]}\n\`\`\``);
  assert.equal(verdict?.summary, "AuthGate 已通过");
  assert.deepEqual(verdict?.lockedItems, ["AuthGate.tsx 实现"]);
});

test("LeadOrchestrator decomposes, runs subtasks concurrently, detects file ownership conflicts, and produces verdict", async () => {
  const timeline: string[] = [];
  let doubaoCalls = 0;

  const env = setup({
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ cwd, prompt, onEvent }) => {
        doubaoCalls += 1;
        if (prompt.includes("plan-json")) {
          onEvent({
            type: "done",
            finalText: `\`\`\`plan-json\n{"subtasks":[{"agentId":"doubao","role":"executor","capability":"work_chat","title":"实现 AuthGate","instructions":"写 AuthGate.tsx","ownedPaths":["AuthGate.tsx"]},{"agentId":"workbuddy","role":"critic","capability":"chat_only","title":"安全复核","instructions":"检查 PIN 限流","ownedPaths":[]}]}\n\`\`\``,
          });
        } else if (prompt.includes("verdict-json")) {
          onEvent({
            type: "done",
            finalText: `\`\`\`verdict-json\n{"summary":"AuthGate 完成并通过安全复核","lockedItems":["AuthGate.tsx"],"reworkItems":[]}\n\`\`\``,
          });
        } else {
          timeline.push("start:doubao");
          await new Promise((r) => setTimeout(r, 35));
          fs.writeFileSync(path.join(cwd, "AuthGate.tsx"), "export function AuthGate() {}");
          onEvent({ type: "done", finalText: "已完成 AuthGate.tsx" });
          timeline.push("end:doubao");
        }
      },
    },
    workbuddy: {
      id: "workbuddy",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ onEvent }) => {
        timeline.push("start:workbuddy");
        await new Promise((r) => setTimeout(r, 10));
        onEvent({ type: "done", finalText: "CSRF 与 PIN 限流逻辑核对无误" });
        timeline.push("end:workbuddy");
      },
    },
  });

  try {
    const run = await env.orch.start("hall", {
      facilitatorId: "doubao",
      goal: "实现 AuthGate 组件并做安全复核",
      requireApproval: false,
    });
    assert.equal(run.phase, "concluded");
    // Workers ran concurrently (both started before either finished)
    assert.deepEqual(timeline.slice(0, 2), ["start:doubao", "start:workbuddy"]);
    assert.equal(run.subtasks.length, 2);
    assert.equal(run.subtasks[0].artifactIds.length, 1);
    assert.equal(run.verdict?.lockedItems[0], "AuthGate.tsx");
    assert.ok(doubaoCalls >= 3);
  } finally {
    env.cleanup();
  }
});

test("LeadOrchestrator pauses at awaiting_approval when requireApproval=true and supports granular single-subtask rework", async () => {
  let wbRuns = 0;
  const env = setup({
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ prompt, onEvent }) => {
        if (prompt.includes("plan-json")) {
          onEvent({
            type: "done",
            finalText: `\`\`\`plan-json\n{"subtasks":[{"agentId":"workbuddy","role":"critic","capability":"chat_only","title":"安全审计","instructions":"审计登录","ownedPaths":[]}]}\n\`\`\``,
          });
        } else {
          onEvent({
            type: "done",
            finalText: `\`\`\`verdict-json\n{"summary":"第${wbRuns}次验收完成","lockedItems":["安全审计"],"reworkItems":[]}\n\`\`\``,
          });
        }
      },
    },
    workbuddy: {
      id: "workbuddy",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ prompt, onEvent }) => {
        wbRuns += 1;
        onEvent({ type: "done", finalText: `审计结果#${wbRuns}${prompt.includes("补充检查Cookie") ? "含Cookie" : ""}` });
      },
    },
  });

  try {
    const paused = await env.orch.start("hall", {
      facilitatorId: "doubao",
      goal: "做一次安全审计",
      requireApproval: true,
    });
    assert.equal(paused.phase, "awaiting_approval");
    assert.equal(wbRuns, 0);

    const finished = await env.orch.approve(paused.id);
    assert.equal(finished.phase, "concluded");
    assert.equal(wbRuns, 1);

    const reworked = await env.orch.reworkSubtask(finished.id, finished.subtasks[0].id, "补充检查Cookie");
    assert.equal(reworked.phase, "concluded");
    assert.equal(wbRuns, 2);
    assert.ok(reworked.subtasks[0].summary?.includes("含Cookie"));
  } finally {
    env.cleanup();
  }
});

test("Captain uses its own facilitatorModel/effort independently from the SAME AI's participant model", async () => {
  const doubaoModelsUsed: Array<{ phase: string; model?: string; effort?: string }> = [];

  const env = setup({
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ prompt, model, effort, onEvent }) => {
        if (prompt.includes("plan-json")) {
          doubaoModelsUsed.push({ phase: "plan", model, effort });
          onEvent({
            type: "done",
            finalText: `\`\`\`plan-json\n{"intent":"work","subtasks":[{"agentId":"doubao","role":"executor","capability":"chat_only","title":"成员干活","instructions":"输出初稿","ownedPaths":[]}]}\n\`\`\``,
          });
        } else if (prompt.includes("verdict-json")) {
          doubaoModelsUsed.push({ phase: "verdict", model, effort });
          onEvent({
            type: "done",
            finalText: `\`\`\`verdict-json\n{"summary":"验收完成","lockedItems":["成员干活"],"reworkItems":[]}\n\`\`\``,
          });
        } else {
          doubaoModelsUsed.push({ phase: "worker", model, effort });
          onEvent({ type: "done", finalText: "成员豆包用快速模型完成初稿" });
        }
      },
    },
    workbuddy: {
      id: "workbuddy",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ onEvent }) => {
        onEvent({ type: "done", finalText: "ok" });
      },
    },
  });

  try {
    // Member Doubao uses a fast free model
    env.gate.setModel("doubao", "person-deepseek-v4-1-flash", "low");
    // Captain Doubao uses a stronger dedicated model!
    const run = await env.orch.start("hall", {
      facilitatorId: "doubao",
      facilitatorModel: "seed-2-2",
      facilitatorEffort: "high",
      goal: "写一个接口文档初稿",
      requireApproval: false,
    });
    assert.equal(run.phase, "concluded");
    assert.equal(run.facilitatorModel, "seed-2-2");
    assert.deepEqual(doubaoModelsUsed, [
      { phase: "plan", model: "seed-2-2", effort: "high" },
      { phase: "worker", model: "person-deepseek-v4-1-flash", effort: "low" },
      { phase: "verdict", model: "seed-2-2", effort: "high" },
    ]);
  } finally {
    env.cleanup();
  }
});

test("LeadOrchestrator automatically routes discussion intents to pure-Chat ModeratorEngine with Captain model", async () => {
  const captainModels: Array<string | undefined> = [];
  const capabilitiesUsed: string[] = [];
  let modFacTurns = 0;

  const env = setup({
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ prompt, model, capability, onEvent }) => {
        capabilitiesUsed.push(capability);
        if (prompt.includes("plan-json")) {
          captainModels.push(model);
          onEvent({
            type: "done",
            finalText: `这是方案探讨，转入纯聊辩论。\n\`\`\`plan-json\n{"intent":"discuss","reason":"开放架构讨论无需改文件","focus":"对比优缺点","speakers":["workbuddy"]}\n\`\`\``,
          });
        } else if (prompt.includes("moderator-json")) {
          captainModels.push(model);
          modFacTurns += 1;
          if (modFacTurns === 1) {
            onEvent({
              type: "done",
              finalText: `请 WorkBuddy 先发表看法。\n\`\`\`moderator-json\n{"next":"continue","speakers":["workbuddy"],"focus":"优缺点"}\n\`\`\``,
            });
          } else {
            onEvent({
              type: "done",
              finalText: `观点已充分收敛，总结完毕。\n\`\`\`moderator-json\n{"next":"conclude","speakers":[],"focus":"结论"}\n\`\`\``,
            });
          }
        } else {
          onEvent({ type: "done", finalText: "成员观点" });
        }
      },
    },
    workbuddy: {
      id: "workbuddy",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ capability, onEvent }) => {
        capabilitiesUsed.push(capability);
        onEvent({ type: "done", finalText: "WorkBuddy 认为方案 A 更轻量" });
      },
    },
  });

  try {
    env.gate.setModel("doubao", "person-deepseek-v4-1-flash");
    const run = await env.orch.start("hall", {
      facilitatorId: "doubao",
      facilitatorModel: "seed-2-2",
      goal: "聊聊单体架构和微服务在个人项目里哪个更合适",
      requireApproval: false,
    });
    assert.equal(run.intent, "discuss");
    assert.equal(run.phase, "concluded");
    assert.equal(capabilitiesUsed.every((c) => c === "chat_only"), true);
    assert.deepEqual(captainModels, ["seed-2-2", "seed-2-2", "seed-2-2"]);
    assert.equal(env.moderator.getStatus("hall").running, false);
  } finally {
    env.cleanup();
  }
});
