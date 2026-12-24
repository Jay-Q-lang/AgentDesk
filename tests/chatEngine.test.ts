import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../server/config.ts";
import { HubDb } from "../server/db.ts";
import { EventBus } from "../server/events.ts";
import { PowerGate } from "../server/powerGate.ts";
import { ChatEngine, parseMentions } from "../server/chatEngine.ts";
import type { CliAdapter } from "../server/adapters/types.ts";
import type { AgentId } from "../server/types.ts";

function setupEnv(adapters: Partial<Record<AgentId, CliAdapter>>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-chat-"));
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const cfgPath = path.join(dir, "config.json");
  const cfg = loadConfig(cfgPath);
  const gate = new PowerGate(cfgPath, cfg);
  gate.setPower("doubao", "on");
  gate.setPower("workbuddy", "on");
  const db = new HubDb(path.join(dir, "hub.sqlite3"), workDir);
  const bus = new EventBus();
  const engine = new ChatEngine({
    db,
    powerGate: gate,
    events: bus,
    uploadsRoot: path.join(dir, "uploads"),
    runsDir: path.join(dir, "runs"),
    adapterResolver: (id) => adapters[id] ?? null,
  });
  return {
    dir,
    workDir,
    db,
    gate,
    bus,
    engine,
    cleanup: () => {
      bus.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("parseMentions resolves @豆包, @WorkBuddy, @全体在线 and ignores offline/locked agents", () => {
  assert.deepEqual(parseMentions("@豆包 帮我写脚本", ["doubao", "workbuddy"]), ["doubao"]);
  assert.deepEqual(parseMentions("@WorkBuddy 和 @豆包 聊聊", ["doubao", "workbuddy"]), ["workbuddy", "doubao"]);
  assert.deepEqual(parseMentions("@全体在线 评审一下", ["doubao", "workbuddy"]), ["doubao", "workbuddy"]);
  assert.deepEqual(parseMentions("@Claude 出来", ["doubao", "workbuddy"]), []);
});

test("ChatEngine runs work_chat agents concurrently without queueing and deduplicates artifacts", async () => {
  const timeline: string[] = [];
  const makeMock = (id: AgentId, fileName: string, delayMs: number): CliAdapter => ({
    id,
    listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
    run: async ({ cwd, onEvent }) => {
      timeline.push(`start:${id}`);
      await new Promise((r) => setTimeout(r, delayMs));
      fs.writeFileSync(path.join(cwd, fileName), `written by ${id}`);
      onEvent({ type: "delta", text: `我是 ${id}` });
      onEvent({ type: "done", finalText: `我是 ${id}` });
      timeline.push(`end:${id}`);
    },
  });

  const env = setupEnv({
    doubao: makeMock("doubao", "a.txt", 45),
    workbuddy: makeMock("workbuddy", "b.txt", 15),
  });

  try {
    const res = await env.engine.sendUserMessage("hall", {
      text: "@全体在线 各自写一个文件",
      sourceChannel: "web",
    });
    await res.done;
    // Always concurrent: both start immediately and faster agent finishes first
    assert.deepEqual(timeline.slice(0, 2), ["start:doubao", "start:workbuddy"]);
    assert.equal(timeline[2], "end:workbuddy");
    const arts = env.db.listArtifacts("hall");
    assert.equal(arts.length, 2);
    assert.deepEqual(arts.map((a) => a.name).sort(), ["a.txt", "b.txt"]);
  } finally {
    env.cleanup();
  }
});

test("ChatEngine runs chat_only agents concurrently without serial blocking", async () => {
  const timeline: string[] = [];
  const makeMock = (id: AgentId, delayMs: number): CliAdapter => ({
    id,
    listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
    run: async ({ onEvent }) => {
      timeline.push(`start:${id}`);
      await new Promise((r) => setTimeout(r, delayMs));
      onEvent({ type: "done", finalText: `chat:${id}` });
      timeline.push(`end:${id}`);
    },
  });

  const env = setupEnv({
    doubao: makeMock("doubao", 40),
    workbuddy: makeMock("workbuddy", 10),
  });
  env.gate.setCapability("doubao", "chat_only");
  env.gate.setCapability("workbuddy", "chat_only");

  try {
    const res = await env.engine.sendUserMessage("hall", { text: "@全体在线 聊聊看法" });
    await res.done;
    // Both start before either finishes; faster one finishes first
    assert.deepEqual(timeline.slice(0, 2), ["start:doubao", "start:workbuddy"]);
    assert.equal(timeline[2], "end:workbuddy");
  } finally {
    env.cleanup();
  }
});

test("splitHallToTopic copies range from anchor message and branchFromConversation inherits memories cleanly", () => {
  const env = setupEnv({});
  try {
    const m1 = env.db.insertMessage({ conversationId: "hall", role: "user", content: "第一句闲聊" });
    const m2 = env.db.insertMessage({ conversationId: "hall", role: "user", content: "开始做汇报PPT" });
    const m3 = env.db.insertMessage({ conversationId: "hall", role: "assistant", agentId: "doubao", content: "大纲如下" });
    env.db.insertMemory({ scope: "conversation", conversationId: "hall", content: "PPT要蓝白配色" });

    const splitTopic = env.engine.splitHallToTopic(m2.id, "汇报PPT专项");
    assert.equal(splitTopic.title, "汇报PPT专项");
    assert.equal(splitTopic.parentConversationId, "hall");
    const splitMsgs = env.db.listMessages(splitTopic.id);
    assert.equal(splitMsgs.length, 2);
    assert.equal(splitMsgs[0].content, "开始做汇报PPT");
    assert.equal(splitMsgs[1].content, "大纲如下");
    assert.ok(env.db.getLatestHallArchive());
    assert.equal(m1.content, "第一句闲聊");

    const branchTopic = env.engine.branchFromConversation(splitTopic.id, m3.id, "汇报PPT-视觉分支");
    assert.equal(branchTopic.parentConversationId, splitTopic.id);
    assert.ok(branchTopic.branchSummary && branchTopic.branchSummary.includes("汇报PPT专项"));
    // Branch starts with clean empty messages, but inherits memories!
    assert.equal(env.db.listMessages(branchTopic.id).length, 0);
    const branchMems = env.db.listMemories(branchTopic.id);
    assert.equal(branchMems.some((m) => m.content === "PPT要蓝白配色"), true);
  } finally {
    env.cleanup();
  }
});

test("ChatEngine rejects @mentioning only offline AI instead of broadcasting to other online AIs", async () => {
  let called = false;
  const makeMock = (id: AgentId): CliAdapter => ({
    id,
    listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
    run: async ({ onEvent }) => {
      called = true;
      onEvent({ type: "done", finalText: "should not run" });
    },
  });
  const env = setupEnv({ doubao: makeMock("doubao"), workbuddy: makeMock("workbuddy") });
  try {
    await assert.rejects(
      () => env.engine.sendUserMessage("hall", { text: "hi @Gemini" }),
      /Gemini.*断电关闭/
    );
    assert.equal(called, false);
  } finally {
    env.cleanup();
  }
});

test("ChatEngine includes newly powered-on foreign AIs (gemini/grok) when no @mention is specified", async () => {
  const ran: AgentId[] = [];
  const makeMock = (id: AgentId): CliAdapter => ({
    id,
    listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
    run: async ({ onEvent }) => {
      ran.push(id);
      onEvent({ type: "done", finalText: `hi from ${id}` });
    },
  });
  const env = setupEnv({
    doubao: makeMock("doubao"),
    workbuddy: makeMock("workbuddy"),
    gemini: makeMock("gemini"),
    grok: makeMock("grok"),
  });
  try {
    env.gate.setBrowserBridgeEnabled(true);
    env.gate.setPower("gemini", "on");
    env.gate.setPower("grok", "on");
    const res = await env.engine.sendUserMessage("hall", { text: "hi 各位" });
    await res.done;
    assert.deepEqual(ran.sort(), ["doubao", "gemini", "grok", "workbuddy"]);
  } finally {
    env.cleanup();
  }
});
