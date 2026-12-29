import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildWorkbuddyArgs, createToolCallStreamFilter, parseWorkbuddyLine, stripLeakedToolCalls } from "../server/adapters/workbuddy.ts";
import { buildDoubaoArgs, parseDoubaoLine } from "../server/adapters/doubao.ts";
import type { CliAdapter } from "../server/adapters/types.ts";
import { loadConfig } from "../server/config.ts";
import { HubDb } from "../server/db.ts";
import { EventBus } from "../server/events.ts";
import { PowerGate } from "../server/powerGate.ts";
import { ChatEngine } from "../server/chatEngine.ts";
import { HeartbeatService } from "../server/heartbeat.ts";
import { ModeratorEngine } from "../server/moderator.ts";
import type { AgentId } from "../server/types.ts";

function setup(adapters: Partial<Record<AgentId, CliAdapter>>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-qq-"));
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const cfgPath = path.join(dir, "config.json");
  const cfg = loadConfig(cfgPath);
  const gate = new PowerGate(cfgPath, cfg);
  gate.setPower("doubao", "on");
  gate.setPower("workbuddy", "on");
  const db = new HubDb(path.join(dir, "hub.sqlite3"), workDir);
  const events = new EventBus();
  const chatEngine = new ChatEngine({
    db,
    powerGate: gate,
    events,
    uploadsRoot: path.join(dir, "uploads"),
    runsDir: path.join(dir, "runs"),
    adapterResolver: (id) => adapters[id] ?? null,
  });
  const moderator = new ModeratorEngine({ db, powerGate: gate, events, chatEngine });
  const heartbeat = new HeartbeatService({ db, powerGate: gate, events, chatEngine });
  return {
    dir,
    db,
    gate,
    events,
    chatEngine,
    moderator,
    heartbeat,
    cleanup: () => {
      heartbeat.stop();
      events.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("WorkBuddy warm stream-json args & session_id parsing + leaked tool XML stripping", () => {
  const args = buildWorkbuddyArgs({
    prompt: "",
    cwd: "D:\\work",
    capability: "chat_only",
    model: "hy4flash-free",
    warmStreamJson: true,
  });
  assert.ok(args.includes("--input-format"));
  assert.ok(args.includes("--strict-mcp-config"));
  assert.ok(args.includes("--tools"));

  const initEvs = parseWorkbuddyLine(JSON.stringify({ type: "system", subtype: "init", model: "hy4flash-free", session_id: "sid-cb-1" }));
  assert.ok(initEvs.some((e) => e.type === "session" && e.sessionId === "sid-cb-1"));

  const cleaned = stripLeakedToolCalls('好的<tool_calls:abc><tool_call:abc>Write</tool_call:abc></tool_calls:abc>明白！');
  assert.equal(cleaned, "好的明白！");
  assert.equal(
    stripLeakedToolCalls('先看看<tool_calls:6124c78e><tool_call:6124c78e>Bash<arg_key:6124c78e>command'),
    "先看看"
  );

  const f = createToolCallStreamFilter();
  let streamed = "";
  for (const chunk of [
    "I'll check files.<tool",
    "_calls:6124c78e><tool_call:6124c78e>Bash<arg_key:6124c78e>cmd</arg_key:6124c78e></tool_call:6124c78e></tool",
    "_calls:6124c78e> Done!",
  ]) {
    streamed += f.push(chunk);
  }
  streamed += f.flush();
  assert.equal(streamed, "I'll check files. Done!");
});

test("Doubao args pass --resume when resuming room session and parse session_id", () => {
  const args = buildDoubaoArgs({
    prompt: "继续",
    cwd: "D:\\work",
    capability: "chat_only",
    resumeSessionId: "cli-1234",
    sandboxDir: "D:\\sandbox",
  });
  assert.equal(args[0], "--resume");
  assert.equal(args[1], "cli-1234");
  const evs = parseDoubaoLine(JSON.stringify({ type: "result", subtype: "success", session_id: "cli-1234", result: "ok" }));
  assert.ok(evs.some((e) => e.type === "session" && e.sessionId === "cli-1234"));
});

test("ChatEngine persists agent_sessions, uses incremental prompt, supports DM, retry & handoff", async () => {
  const seenPrompts: string[] = [];
  const makeMock = (id: AgentId): CliAdapter => ({
    id,
    listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
    run: async ({ prompt, onEvent }) => {
      seenPrompts.push(prompt);
      onEvent({ type: "session", sessionId: `sid-${id}` });
      onEvent({ type: "done", finalText: `${id}:ok` });
    },
  });
  const env = setup({ doubao: makeMock("doubao"), workbuddy: makeMock("workbuddy") });
  try {
    // 1. DM conversation routes strictly to the DM AI
    const dm = env.chatEngine.ensureDmConversation("workbuddy");
    assert.equal(dm.kind, "dm");
    const r1 = await env.chatEngine.sendUserMessage(dm.id, { text: "第一句" });
    await r1.done;
    assert.deepEqual(r1.targets, ["workbuddy"]);
    assert.equal(env.db.getAgentSession(dm.id, "workbuddy")?.sessionId, "sid-workbuddy");

    // 2. Another message arrives, then second turn gets incremental delta prompt header + board injection!
    env.db.insertMessage({ conversationId: dm.id, role: "assistant", agentId: "doubao", content: "豆包中途插了一句", status: "done" });
    env.db.updateConversation(dm.id, { board: "已拍板：采用热会话" });
    const r2 = await env.chatEngine.sendUserMessage(dm.id, { text: "第二句" });
    await r2.done;
    assert.ok(seenPrompts[1].includes("自你上次发言后的增量新消息"));
    assert.ok(seenPrompts[1].includes("豆包中途插了一句"));
    assert.ok(seenPrompts[1].includes("已拍板：采用热会话"));

    // 3. Single-message retry & handoff to worker
    const msgs = env.db.listMessages(dm.id).filter((m) => m.role === "assistant");
    await env.chatEngine.retryMessage(msgs[0].id).done;
    const handoffMsg = await env.chatEngine.handoffMessageToWorker(msgs[0].id, "doubao").done;
    assert.equal(handoffMsg.agentId, "doubao");
    assert.equal(handoffMsg.capability, "work_chat");
  } finally {
    env.cleanup();
  }
});

test("ModeratorEngine skips a failing speaker without killing the rest of the room & updates board on conclude", async () => {
  const env = setup({
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ prompt, onEvent }) => {
        if (prompt.includes("隐形主理人")) {
          onEvent({
            type: "done",
            finalText: '```moderator-json\n{"action":"conclude","speakers":[],"message":"最终共识：先提速再做QQ界面。"}\n```',
          });
        } else {
          onEvent({ type: "done", finalText: "豆包发言" });
        }
      },
    },
    workbuddy: {
      id: "workbuddy",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async () => {
        throw new Error("模拟单人断连");
      },
    },
  });
  try {
    await env.moderator.start("hall", {
      enabled: true,
      facilitator: "doubao",
      participants: ["doubao", "workbuddy"],
      maxRounds: 3,
      allowWrite: false,
      initialSpeakers: ["doubao", "workbuddy"],
    });
    const conv = env.db.getConversation("hall")!;
    assert.ok(conv.board?.includes("最终共识"));
    const msgs = env.db.listMessages("hall");
    assert.ok(msgs.some((m) => m.agentId === "doubao" && m.content.includes("豆包发言")));
    assert.ok(msgs.some((m) => m.agentId === "workbuddy" && m.status === "error"));
    assert.ok(msgs.some((m) => m.moderatorMeta?.part === "conclude" && m.content.includes("最终共识")));
  } finally {
    env.cleanup();
  }
});

test("HeartbeatService posts a proactive bubble only when helpful and stays quiet on NO_NEED", async () => {
  let reply = "NO_NEED";
  const env = setup({
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ onEvent }) => {
        onEvent({ type: "done", finalText: reply });
      },
    },
  });
  try {
    env.db.insertMessage({ conversationId: "hall", role: "user", content: "先讨论到这里" });
    const silent = await env.heartbeat.runCheck("hall", "doubao");
    assert.equal(silent.posted, false);

    reply = "刚想到语音克隆那一步还没定采样率，要不要我顺手查一下？";
    const proactive = await env.heartbeat.runCheck("hall", "doubao");
    assert.equal(proactive.posted, true);
    const last = env.db.listMessages("hall").at(-1)!;
    assert.equal(last.isProactive, true);

    // Regression: lastHeartbeatAt must be >= conversation.updatedAt so Heartbeat NEVER self-triggers!
    const convAfter = env.db.getConversation("hall")!;
    assert.ok(convAfter.lastHeartbeatAt && Date.parse(convAfter.lastHeartbeatAt) >= Date.parse(convAfter.updatedAt));
  } finally {
    env.cleanup();
  }
});
