import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../server/config.ts";
import { HubDb } from "../server/db.ts";
import { EventBus } from "../server/events.ts";
import { PowerGate } from "../server/powerGate.ts";
import { ChatEngine, parseLeadingMention, parseMentions } from "../server/chatEngine.ts";
import { ProjectMemoryStore } from "../server/projectMemory.ts";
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
  const projectMemory = new ProjectMemoryStore(path.join(dir, "project-memories"));
  const db = new HubDb(path.join(dir, "hub.sqlite3"), workDir, projectMemory);
  const bus = new EventBus();
  const engine = new ChatEngine({
    db,
    powerGate: gate,
    events: bus,
    uploadsRoot: path.join(dir, "uploads"),
    runsDir: path.join(dir, "runs"),
    adapterResolver: (id) => adapters[id] ?? null,
    projectMemory,
  });
  const conv = db.createConversation({ title: "单兵测试任务", workDir, primaryWorker: "doubao" });
  return {
    dir,
    workDir,
    db,
    gate,
    bus,
    projectMemory,
    engine,
    conv,
    cleanup: () => {
      bus.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("parseLeadingMention & parseMentions resolve valid V2 agents and ignore removed trae/all aliases", () => {
  assert.deepEqual(parseLeadingMention("@豆包 帮我写脚本", ["doubao", "workbuddy"]), { agentId: "doubao", online: true });
  assert.deepEqual(parseLeadingMention("@Gemini 审一下方案", ["doubao", "workbuddy"]), { agentId: "gemini", online: false });
  assert.equal(parseLeadingMention("@trae 写代码", ["doubao", "workbuddy"]), null);
  assert.equal(parseLeadingMention("@全体在线 聊聊", ["doubao", "workbuddy"]), null);
  assert.deepEqual(parseMentions("@WorkBuddy 和 @豆包", ["doubao", "workbuddy"]), ["workbuddy", "doubao"]);
  assert.deepEqual(parseMentions("@Claude 出来", ["doubao", "workbuddy"]), []);
});

test("ChatEngine defaults strictly to 1 primaryWorker (NEVER broadcasts to all online agents) and records artifacts", async () => {
  const ran: AgentId[] = [];
  const makeMock = (id: AgentId): CliAdapter => ({
    id,
    listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
    run: async ({ cwd, onEvent }) => {
      ran.push(id);
      fs.writeFileSync(path.join(cwd, `${id}.txt`), `written by ${id}`);
      onEvent({ type: "delta", text: `我是 ${id}` });
      onEvent({ type: "done", finalText: `我是 ${id}` });
    },
  });

  const env = setupEnv({
    doubao: makeMock("doubao"),
    workbuddy: makeMock("workbuddy"),
    gemini: makeMock("gemini"),
  });
  env.gate.setBrowserBridgeEnabled(true);
  env.gate.setPower("gemini", "on");

  try {
    const res = await env.engine.sendUserMessage(env.conv.id, {
      text: "帮我生成一个文件",
      sourceChannel: "web",
    });
    await res.done;
    assert.deepEqual(res.targets, ["doubao"]);
    assert.deepEqual(ran, ["doubao"]);
    const arts = env.db.listArtifacts(env.conv.id);
    assert.equal(arts.length, 1);
    assert.equal(arts[0].name, "doubao.txt");
  } finally {
    env.cleanup();
  }
});

test("ChatEngine rejects leading @mention of offline AI instead of falling back to other agents", async () => {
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
      () => env.engine.sendUserMessage(env.conv.id, { text: "@Gemini 看一下" }),
      /Gemini.*断电关闭/
    );
    assert.equal(called, false);
  } finally {
    env.cleanup();
  }
});

test("ChatEngine routes explicit targetAgentId to online foreign brain in chat_only mode and injects projectMemory", async () => {
  let capturedPrompt = "";
  let capturedCap = "";
  const makeMock = (id: AgentId): CliAdapter => ({
    id,
    listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
    run: async ({ prompt, capability, onEvent }) => {
      capturedPrompt = prompt;
      capturedCap = capability;
      onEvent({ type: "done", finalText: `advisor:${id}` });
    },
  });
  const env = setupEnv({
    doubao: makeMock("doubao"),
    gemini: makeMock("gemini"),
  });
  env.gate.setBrowserBridgeEnabled(true);
  env.gate.setPower("gemini", "on");
  env.projectMemory.write(env.workDir, "# 项目规则\n- 严禁修改公共 API 签名\n");

  try {
    const res = await env.engine.sendUserMessage(env.conv.id, {
      text: "帮我评审这个架构方案",
      targetAgentId: "gemini",
    });
    const replies = await res.done;
    assert.deepEqual(res.targets, ["gemini"]);
    assert.equal(replies.length, 1);
    assert.equal(capturedCap, "chat_only");
    assert.match(capturedPrompt, /严禁修改公共 API 签名/);
    assert.match(capturedPrompt, /帮我评审这个架构方案/);
  } finally {
    env.cleanup();
  }
});
