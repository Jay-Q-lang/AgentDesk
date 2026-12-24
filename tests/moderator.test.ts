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
import { ModeratorEngine, parseModeratorDecision } from "../server/moderator.ts";
import type { CliAdapter } from "../server/adapters/types.ts";
import type { AgentId } from "../server/types.ts";

function setupModerator(adapters: Partial<Record<AgentId, CliAdapter>>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-mod-"));
  const workDir = path.join(dir, "work");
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
  const mod = new ModeratorEngine({ db, powerGate: gate, events: bus, chatEngine: chat });
  return {
    db,
    gate,
    chat,
    mod,
    cleanup: () => {
      bus.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("parseModeratorDecision strips fenced moderator-json block and falls back gracefully on malformed JSON", () => {
  const raw = `我们先讨论方案。\n\`\`\`moderator-json\n{"next":"continue","speakers":["workbuddy"],"focus":"检查风险"}\n\`\`\``;
  const parsed = parseModeratorDecision(raw);
  assert.equal(parsed.displayText, "我们先讨论方案。");
  assert.equal(parsed.decision?.next, "continue");
  assert.deepEqual(parsed.decision?.speakers, ["workbuddy"]);

  const broken = `只说了自然语言没给 JSON\n\`\`\`moderator-json\n{broken json\n\`\`\``;
  const fallback = parseModeratorDecision(broken);
  assert.equal(fallback.decision, null);
  assert.equal(fallback.displayText, "只说了自然语言没给 JSON");
});

test("ModeratorEngine runs multi-round chat_only discussion and concludes cleanly", async () => {
  let doubaoCalls = 0;
  const seenCapabilities: string[] = [];
  const env = setupModerator({
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ capability, onEvent }) => {
        seenCapabilities.push(capability);
        doubaoCalls += 1;
        if (doubaoCalls === 1) {
          onEvent({
            type: "done",
            finalText: `开场：先听 WorkBuddy 的意见。\n\`\`\`moderator-json\n{"next":"continue","speakers":["workbuddy"],"focus":"性能"}\n\`\`\``,
          });
        } else {
          onEvent({
            type: "done",
            finalText: `总结：达成共识。\n\`\`\`moderator-json\n{"next":"conclude","speakers":[],"focus":"收尾"}\n\`\`\``,
          });
        }
      },
    },
    workbuddy: {
      id: "workbuddy",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ capability, onEvent }) => {
        seenCapabilities.push(capability);
        onEvent({ type: "done", finalText: "我认为 SQLite 方案最稳。" });
      },
    },
  });

  try {
    const done = env.mod.start(
      "hall",
      { enabled: true, facilitator: "doubao", participants: ["doubao", "workbuddy"], maxRounds: 3, allowWrite: false },
      "讨论数据库选型"
    );
    await done;
    assert.equal(seenCapabilities.every((c) => c === "chat_only"), true);
    const msgs = env.db.listMessages("hall");
    assert.equal(msgs.some((m) => m.moderatorMeta?.part === "conclude"), true);
    // Ensure hidden JSON was stripped from displayed message content
    assert.equal(msgs.some((m) => m.content.includes("moderator-json")), false);
  } finally {
    env.cleanup();
  }
});

test("ModeratorEngine handles missing JSON gracefully up to maxRounds without stalling", async () => {
  const env = setupModerator({
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ onEvent }) => {
        onEvent({ type: "done", finalText: "没有输出 JSON 控制块" });
      },
    },
    workbuddy: {
      id: "workbuddy",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ onEvent }) => {
        onEvent({ type: "done", finalText: "赞同继续" });
      },
    },
  });

  try {
    await env.mod.start(
      "hall",
      { enabled: true, facilitator: "doubao", participants: ["doubao", "workbuddy"], maxRounds: 2, allowWrite: false },
      "无 JSON 容错测试"
    );
    assert.equal(env.mod.getStatus("hall").running, false);
    const msgs = env.db.listMessages("hall");
    assert.ok(msgs.length >= 4);
  } finally {
    env.cleanup();
  }
});

test("Force interject aborts active speaker immediately and redirects next moderator round without double-advancing", async () => {
  let wbStartedResolve!: () => void;
  const wbStarted = new Promise<void>((r) => {
    wbStartedResolve = r;
  });
  let facilitatorPrompts: string[] = [];
  let facilitatorCount = 0;

  const env = setupModerator({
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ prompt, onEvent }) => {
        facilitatorPrompts.push(prompt);
        facilitatorCount += 1;
        if (facilitatorCount === 1) {
          onEvent({
            type: "done",
            finalText: `第一轮\n\`\`\`moderator-json\n{"next":"continue","speakers":["workbuddy"],"focus":"旧方向"}\n\`\`\``,
          });
        } else {
          onEvent({
            type: "done",
            finalText: `收到插话，按新方向收尾。\n\`\`\`moderator-json\n{"next":"conclude","speakers":[],"focus":"新方向"}\n\`\`\``,
          });
        }
      },
    },
    workbuddy: {
      id: "workbuddy",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ signal, onEvent }) => {
        wbStartedResolve();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            onEvent({ type: "done", finalText: "不应正常完成" });
            resolve();
          }, 5000);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true }
          );
        });
      },
    },
  });

  try {
    const loop = env.mod.start(
      "hall",
      { enabled: true, facilitator: "doubao", participants: ["doubao", "workbuddy"], maxRounds: 4, allowWrite: false },
      "讨论旧方向"
    );
    await wbStarted;
    env.mod.interject("hall", "停！改聊成本控制！", "force");
    await loop;

    assert.equal(facilitatorCount, 2);
    assert.ok(facilitatorPrompts[1].includes("停！改聊成本控制！"));
    const msgs = env.db.listMessages("hall");
    assert.equal(msgs.some((m) => m.agentId === "workbuddy" && m.status === "stopped"), true);
    assert.equal(msgs.some((m) => m.isInterject && m.content === "停！改聊成本控制！"), true);
  } finally {
    env.cleanup();
  }
});

test("ModeratorEngine stays SILENT on silent_next, steers only on steer, and posts final summary on conclude", async () => {
  let facCalls = 0;
  let wbCalls = 0;
  const env = setupModerator({
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ prompt, onEvent }) => {
        if (prompt.includes("moderator-json")) {
          facCalls += 1;
          if (facCalls === 1) {
            // Round 2: stay completely silent! No Captain bubble should be created!
            onEvent({
              type: "done",
              finalText: `\`\`\`moderator-json\n{"action":"silent_next","speakers":["workbuddy"],"focus":"继续深入","message":""}\n\`\`\``,
            });
          } else if (facCalls === 2) {
            // Round 3: brief steer!
            onEvent({
              type: "done",
              finalText: `\`\`\`moderator-json\n{"action":"steer","speakers":["workbuddy"],"focus":"回到主线","message":"别跑题，直接回答核心矛盾。"}\n\`\`\``,
            });
          } else {
            // Round 4: post-meeting summary!
            onEvent({
              type: "done",
              finalText: `\`\`\`moderator-json\n{"action":"conclude","speakers":[],"focus":"收口","message":"会后总结：核心分歧清晰，建议执行方案 A。"}\n\`\`\``,
            });
          }
        } else {
          onEvent({ type: "done", finalText: "豆包发言" });
        }
      },
    },
    workbuddy: {
      id: "workbuddy",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ onEvent }) => {
        wbCalls += 1;
        onEvent({ type: "done", finalText: `WorkBuddy 第 ${wbCalls} 轮观点` });
      },
    },
  });

  try {
    await env.mod.start("hall", {
      enabled: true,
      facilitator: "doubao",
      participants: ["workbuddy"],
      initialSpeakers: ["workbuddy"],
      maxRounds: 8,
      allowWrite: false,
      goal: "测试静默旁听与按需牵引",
    });

    const msgs = env.db.listMessages("hall");
    const captainMsgs = msgs.filter((m) => m.agentId === "doubao");
    // Round 2 was silent_next -> ZERO bubble; only Round 3 steer + Round 4 conclude = 2 Captain bubbles!
    assert.equal(captainMsgs.length, 2);
    assert.equal(captainMsgs[0].moderatorMeta?.part, "facilitate");
    assert.equal(captainMsgs[0].content, "别跑题，直接回答核心矛盾。");
    assert.equal(captainMsgs[1].moderatorMeta?.part, "conclude");
    assert.ok(captainMsgs[1].content.includes("会后总结"));
    // WorkBuddy spoke in Round 1 (initial) + Round 2 (silent_next) + Round 3 (steer) = 3 times
    assert.equal(wbCalls, 3);
  } finally {
    env.cleanup();
  }
});

test("ModeratorEngine.interject attaches uploaded images/files to user bubble and delivers them to Captain & speakers", async () => {
  const seenPrompts: string[] = [];
  let wbStartedResolve!: () => void;
  const wbStarted = new Promise<void>((r) => {
    wbStartedResolve = r;
  });
  let facCount = 0;

  const env = setupModerator({
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ prompt, onEvent }) => {
        seenPrompts.push(prompt);
        facCount += 1;
        if (facCount === 1) {
          onEvent({
            type: "done",
            finalText: `\`\`\`moderator-json\n{"action":"steer","speakers":["workbuddy"],"focus":"先聊","message":"开始"}\n\`\`\``,
          });
        } else {
          onEvent({
            type: "done",
            finalText: `\`\`\`moderator-json\n{"action":"conclude","speakers":[],"focus":"收口","message":"收到图片并总结"}\n\`\`\``,
          });
        }
      },
    },
    workbuddy: {
      id: "workbuddy",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ signal, onEvent }) => {
        wbStartedResolve();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            onEvent({ type: "done", finalText: "done" });
            resolve();
          }, 5000);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true }
          );
        });
      },
    },
  });

  try {
    const uploadArt = env.db.insertArtifact({
      conversationId: "hall",
      path: "D:\\work\\openclaw-hub\\data\\hub\\uploads\\hall\\demo.png",
      name: "demo.png",
      mime: "image/png",
      size: 1234,
      kind: "upload",
    });

    const loop = env.mod.start(
      "hall",
      { enabled: true, facilitator: "doubao", participants: ["workbuddy"], maxRounds: 5, allowWrite: false },
      "先讨论"
    );
    await wbStarted;
    // Interject with image-only (empty text) — must succeed and link artifact to user message!
    env.mod.interject("hall", "", "force", [uploadArt.id]);
    await loop;

    const updatedArt = env.db.getArtifact(uploadArt.id);
    assert.ok(updatedArt?.messageId);
    const interjectMsg = env.db.getMessage(updatedArt!.messageId!);
    assert.equal(interjectMsg?.isInterject, true);
    assert.equal(seenPrompts.some((p) => p.includes("demo.png")), true);
  } finally {
    env.cleanup();
  }
});
