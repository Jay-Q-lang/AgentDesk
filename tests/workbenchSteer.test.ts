import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { ChatEngine } from "../server/chatEngine.ts";
import { loadConfig } from "../server/config.ts";
import { HubDb } from "../server/db.ts";
import { EventBus } from "../server/events.ts";
import { createHubServer } from "../server/index.ts";
import { PowerGate } from "../server/powerGate.ts";
import { ProjectMemoryStore } from "../server/projectMemory.ts";
import { initGitRepo } from "../server/worktree.ts";
import type { CliAdapter } from "../server/adapters/types.ts";
import type { AgentId, HubEvent } from "../server/types.ts";

test("Single-worker routing: primaryWorker > fallback domestic > leading @Agent > explicit targetAgentId + includeDiff", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-v2-route-"));
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, "index.js"), "export const answer = 1;\n", "utf8");
  await initGitRepo(workDir);
  // Dirty the working tree so includeDiff attaches real unified diff
  fs.writeFileSync(path.join(workDir, "index.js"), "export const answer = 42;\n", "utf8");

  const seen: Array<{ id: AgentId; cap: string; prompt: string }> = [];
  const makeAdapter = (id: AgentId): CliAdapter => ({
    id,
    listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
    run: async ({ capability, prompt, onEvent }) => {
      seen.push({ id, cap: capability, prompt });
      onEvent({ type: "done", finalText: `ok:${id}` });
    },
  });

  const cfgPath = path.join(dir, "config.json");
  const cfg = loadConfig(cfgPath);
  const gate = new PowerGate(cfgPath, cfg);
  gate.setBrowserBridgeEnabled(true);
  gate.setPower("doubao", "on");
  gate.setPower("workbuddy", "on");
  gate.setPower("gemini", "on");

  const projectMemory = new ProjectMemoryStore(path.join(dir, "project-memories"));
  const db = new HubDb(path.join(dir, "hub.sqlite3"), workDir, projectMemory);
  const events = new EventBus();
  const engine = new ChatEngine({
    db,
    powerGate: gate,
    events,
    uploadsRoot: path.join(dir, "uploads"),
    runsDir: path.join(dir, "runs"),
    adapterResolver: (id) => makeAdapter(id),
    projectMemory,
  });

  try {
    const conv = db.createConversation({ title: "路由测试", workDir, primaryWorker: "workbuddy" });

    // 1. Default routes strictly to primaryWorker ("workbuddy"), never broadcasts to doubao or gemini
    const r1 = await engine.sendUserMessage(conv.id, { text: "实现功能 A" });
    await r1.done;
    assert.deepEqual(r1.targets, ["workbuddy"]);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].id, "workbuddy");

    // 2. Power off primaryWorker -> falls back cleanly to the other online domestic worker ("doubao"), NOT foreign gemini!
    gate.setPower("workbuddy", "off");
    const r2 = await engine.sendUserMessage(conv.id, { text: "实现功能 B" });
    await r2.done;
    assert.deepEqual(r2.targets, ["doubao"]);
    assert.equal(seen[1].id, "doubao");

    // 3. Explicit targetAgentId="gemini" with includeDiff=true attaches real Git Diff and forces chat_only
    const r3 = await engine.sendUserMessage(conv.id, {
      text: "审查我的改动有没有坑",
      targetAgentId: "gemini",
      includeDiff: true,
    });
    await r3.done;
    assert.deepEqual(r3.targets, ["gemini"]);
    assert.equal(seen[2].id, "gemini");
    assert.equal(seen[2].cap, "chat_only");
    assert.match(seen[2].prompt, /当前工作区 Git 改动 Diff/);
    assert.match(seen[2].prompt, /\+export const answer = 42;/);
    assert.match(seen[2].prompt, /审查我的改动有没有坑/);
  } finally {
    events.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Auto Verify Gate runs ONLY when domestic work_chat finishes done with file edits, and skips pure Q&A", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-v2-gate-"));
  const workDir = path.join(dir, "proj");
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(
    path.join(workDir, "check.js"),
    `const fs = require("node:fs"); const v = fs.readFileSync("val.txt", "utf8").trim(); if (v !== "OK") { console.error("BAD:" + v); process.exit(1); } console.log("GATE_OK");\n`,
    "utf8"
  );
  fs.writeFileSync(path.join(workDir, "val.txt"), "INIT\n", "utf8");

  let mode: "qa" | "bad_edit" | "good_edit" = "qa";
  const mockDoubao: CliAdapter = {
    id: "doubao",
    listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
    run: async ({ cwd, onEvent }) => {
      if (mode === "bad_edit") {
        fs.writeFileSync(path.join(cwd, "val.txt"), "WRONG\n", "utf8");
      } else if (mode === "good_edit") {
        fs.writeFileSync(path.join(cwd, "val.txt"), "OK\n", "utf8");
      }
      onEvent({ type: "done", finalText: `finished:${mode}` });
    },
  };

  const cfgPath = path.join(dir, "config.json");
  const gate = new PowerGate(cfgPath, loadConfig(cfgPath));
  gate.setPower("doubao", "on");
  const db = new HubDb(path.join(dir, "hub.sqlite3"), workDir);
  const events = new EventBus();
  const upserts: HubEvent[] = [];
  events.onEvent((ev) => {
    if (ev.type === "message.upsert") upserts.push(ev);
  });
  const engine = new ChatEngine({
    db,
    powerGate: gate,
    events,
    uploadsRoot: path.join(dir, "uploads"),
    runsDir: path.join(dir, "runs"),
    adapterResolver: (id) => (id === "doubao" ? mockDoubao : null),
  });

  try {
    const proj = db.createProject({ name: "GateProj", workDir, verifyCommand: "node check.js" });
    const conv = db.createConversation({ title: "门禁任务", workDir, projectId: proj.id, primaryWorker: "doubao" });

    // 1. Pure Q&A without file modifications -> verifyGate stays null
    mode = "qa";
    const [qaMsg] = await (await engine.sendUserMessage(conv.id, { text: "解释一下 val.txt" })).done;
    assert.equal(qaMsg.verifyGate, null);

    // 2. Edit that fails verifyCommand -> verifyGate persisted as passed: false
    mode = "bad_edit";
    const [badMsg] = await (await engine.sendUserMessage(conv.id, { text: "改 val.txt" })).done;
    assert.ok(badMsg.verifyGate);
    assert.equal(badMsg.verifyGate.passed, false);
    assert.equal(badMsg.verifyGate.exitCode, 1);
    assert.match(badMsg.verifyGate.output, /BAD:WRONG/);

    // 3. Edit that passes verifyCommand -> verifyGate persisted as passed: true and broadcast via message.upsert
    mode = "good_edit";
    const [goodMsg] = await (await engine.sendUserMessage(conv.id, { text: "修好 val.txt" })).done;
    assert.ok(goodMsg.verifyGate);
    assert.equal(goodMsg.verifyGate.passed, true);
    assert.equal(goodMsg.verifyGate.exitCode, 0);
    assert.match(goodMsg.verifyGate.output, /GATE_OK/);
    assert.equal(db.getMessage(goodMsg.id)?.verifyGate?.passed, true);
    assert.equal(
      upserts.some((e) => e.type === "message.upsert" && e.message.id === goodMsg.id && e.message.verifyGate?.passed === true),
      true
    );
  } finally {
    events.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Mid-flight steerConversation aborts running turn, preserves partial excerpt, resumes same agent, and falls back when idle", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-v2-steer-"));
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir, { recursive: true });

  let runCount = 0;
  let firstAborted = false;
  let secondPrompt = "";
  let firstStartedResolve!: () => void;
  const firstStarted = new Promise<void>((r) => {
    firstStartedResolve = r;
  });

  const mockWb: CliAdapter = {
    id: "workbuddy",
    listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
    run: async ({ prompt, signal, onEvent }) => {
      runCount += 1;
      if (runCount === 1) {
        onEvent({ type: "delta", text: "已经写完了第一部分核心逻辑，正准备改 CSS 样式..." });
        firstStartedResolve();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            onEvent({ type: "done", finalText: "should have been aborted" });
            resolve();
          }, 8000);
          signal.addEventListener(
            "abort",
            () => {
              firstAborted = true;
              clearTimeout(timer);
              resolve();
            },
            { once: true }
          );
        });
        return;
      }
      secondPrompt = prompt;
      onEvent({ type: "done", finalText: "收到纠偏，保留已完成逻辑且不改 CSS 样式！" });
    },
  };

  const hub = createHubServer({
    dataDir: path.join(dir, "data"),
    defaultWorkDir: workDir,
    adapterResolver: (id) => (id === "workbuddy" ? mockWb : null),
  });
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", () => resolve()));
  const port = (hub.server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  hub.powerGate.setPower("workbuddy", "on");

  try {
    const conv = hub.db.createConversation({ title: "插话微调测试", workDir, primaryWorker: "workbuddy" });

    // 1. Start slow run
    const firstTurn = await hub.chatEngine.sendUserMessage(conv.id, { text: "帮我重构页面和样式" });
    await firstStarted;

    // 2. Call POST /api/conversations/:id/steer mid-flight!
    const steerRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/steer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "别动 CSS 样式，只改逻辑就行" }),
    });
    assert.equal(steerRes.status, 202);
    const steerBody = (await steerRes.json()) as {
      steered: boolean;
      targets: AgentId[];
      interruptedMessageIds: string[];
      userMessage: { isInterject: boolean; content: string };
    };
    assert.equal(steerBody.steered, true);
    assert.deepEqual(steerBody.targets, ["workbuddy"]);
    assert.equal(steerBody.interruptedMessageIds.length, 1);
    assert.equal(steerBody.userMessage.isInterject, true);

    await firstTurn.done;
    await new Promise((r) => setTimeout(r, 120));

    assert.equal(firstAborted, true);
    const msgs = hub.db.listMessages(conv.id);
    const interrupted = msgs.find((m) => m.id === steerBody.interruptedMessageIds[0]);
    assert.equal(interrupted?.status, "stopped");
    assert.match(secondPrompt, /中途纠偏指令/);
    assert.match(secondPrompt, /已经写完了第一部分核心逻辑/);
    assert.match(secondPrompt, /别动 CSS 样式，只改逻辑就行/);
    assert.equal(msgs.some((m) => m.role === "assistant" && m.status === "done" && m.content.includes("不改 CSS 样式")), true);

    // 3. When nothing is running, steerConversation cleanly falls back to normal sendUserMessage
    const fallback = await hub.chatEngine.steerConversation(conv.id, { text: "空闲时调用 steer" });
    await fallback.done;
    assert.equal(fallback.steered, false);
    assert.deepEqual(fallback.targets, ["workbuddy"]);
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Safe idempotent V2 SQLite migration preserves memories -> PROJECT_MEMORY.md, migrates hall & dm, and drops V1 tables", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-v2-migrate-"));
  const defaultWorkDir = path.join(dir, "default-work");
  const projWorkDir = path.join(dir, "proj-http");
  fs.mkdirSync(defaultWorkDir, { recursive: true });
  fs.mkdirSync(projWorkDir, { recursive: true });

  const dbPath = path.join(dir, "hub.sqlite3");
  const pmDir = path.join(dir, "project-memories");

  // Seed a realistic V1 SQLite database before opening with HubDb
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'topic',
      dm_agent_id TEXT,
      project_id TEXT,
      is_hall INTEGER NOT NULL DEFAULT 0,
      is_pinned INTEGER NOT NULL DEFAULT 0,
      work_dir TEXT NOT NULL,
      active_agents_json TEXT NOT NULL DEFAULT '["doubao","workbuddy","trae"]',
      muted_agents_json TEXT NOT NULL DEFAULT '[]',
      parent_conversation_id TEXT,
      branch_summary TEXT,
      board TEXT,
      heartbeat_enabled INTEGER NOT NULL DEFAULT 0,
      last_heartbeat_at TEXT,
      moderator_config_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      agent_id TEXT,
      model TEXT,
      effort TEXT,
      capability TEXT,
      status TEXT NOT NULL DEFAULT 'done',
      content TEXT NOT NULL DEFAULT '',
      thinking TEXT,
      quote_message_id TEXT,
      is_interject INTEGER NOT NULL DEFAULT 0,
      is_proactive INTEGER NOT NULL DEFAULT 0,
      usage_json TEXT,
      steps_json TEXT NOT NULL DEFAULT '[]',
      error_text TEXT,
      duration_ms INTEGER,
      moderator_meta_json TEXT,
      source_channel TEXT NOT NULL DEFAULT 'web',
      created_at TEXT NOT NULL
    );
    CREATE TABLE memories (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      conversation_id TEXT,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      work_dir TEXT NOT NULL,
      verify_command TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE ledger_tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL);
    CREATE TABLE orchestrations (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL);
    CREATE TABLE hall_archives (id TEXT PRIMARY KEY, boundary_message_id TEXT NOT NULL);
    CREATE TABLE kv_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
  `);

  const ts = "2026-12-28T00:00:00.000Z";
  rawDb.prepare("INSERT INTO projects VALUES (?, ?, ?, ?, ?, ?)").run("p1", "http", projWorkDir, "npm test", ts, ts);
  rawDb
    .prepare(
      "INSERT INTO conversations (id, title, kind, dm_agent_id, project_id, is_hall, is_pinned, work_dir, active_agents_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run("hall", "日常协作大厅", "hall", null, null, 1, 1, defaultWorkDir, '["doubao","trae"]', ts, ts);
  rawDb
    .prepare(
      "INSERT INTO conversations (id, title, kind, dm_agent_id, project_id, is_hall, is_pinned, work_dir, active_agents_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run("dm-workbuddy", "与 WorkBuddy 私聊", "dm", "workbuddy", null, 0, 0, defaultWorkDir, '["workbuddy"]', ts, ts);
  rawDb
    .prepare(
      "INSERT INTO conversations (id, title, kind, dm_agent_id, project_id, is_hall, is_pinned, work_dir, active_agents_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run("c-proj", "http · 协作", "topic", null, "p1", 0, 0, projWorkDir, '["doubao","workbuddy"]', ts, ts);

  rawDb
    .prepare("INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)")
    .run("m-hall-1", "hall", "user", "历史大事记", ts);
  rawDb
    .prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?)")
    .run("mem1", "global", null, "始终用中文回复", ts);
  rawDb
    .prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?)")
    .run("mem2", "global", null, "始终用中文回复", ts); // duplicate must be deduped!
  rawDb
    .prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?)")
    .run("mem3", "conversation", "c-proj", "http 项目使用 Node 24", ts);
  rawDb.close();

  const pm = new ProjectMemoryStore(pmDir);

  try {
    // First boot runs migration
    const db1 = new HubDb(dbPath, defaultWorkDir, pm);
    assert.equal(db1.getMeta("v2_migrated"), "1");

    // 1. Memories migrated & deduped into PROJECT_MEMORY.md store
    const globalMemText = pm.read(defaultWorkDir);
    assert.match(globalMemText, /migrated from v1 memories/);
    assert.equal((globalMemText.match(/始终用中文回复/g) ?? []).length, 1);
    const projMemText = pm.read(projWorkDir);
    assert.match(projMemText, /http 项目使用 Node 24/);

    // 2. Non-empty hall converted to quick conv titled '历史协作记录'
    const hallConv = db1.getConversation("hall");
    assert.ok(hallConv);
    assert.equal(hallConv.kind, "quick");
    assert.equal(hallConv.title, "历史协作记录");
    assert.equal(hallConv.activeAgents.includes("trae" as AgentId), false);

    // 3. dm_agent_id='workbuddy' migrated to primaryWorker='workbuddy' & kind='quick'; project conv -> kind='task'
    const dmConv = db1.getConversation("dm-workbuddy");
    assert.equal(dmConv?.primaryWorker, "workbuddy");
    assert.equal(dmConv?.kind, "quick");

    const projConv = db1.getConversation("c-proj");
    assert.equal(projConv?.kind, "task");
    assert.equal(projConv?.primaryWorker, "doubao");

    db1.close();

    // 4. Verify obsolete tables were physically dropped
    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    const tables = (inspectDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
      (r) => r.name
    );
    for (const dropped of ["ledger_tasks", "orchestrations", "hall_archives", "memories"]) {
      assert.equal(tables.includes(dropped), false, `table ${dropped} must be dropped`);
    }
    inspectDb.close();

    // 5. Reopening DB is 100% idempotent (no duplicate rules, no re-seeded hall)
    const db2 = new HubDb(dbPath, defaultWorkDir, pm);
    assert.equal((pm.read(defaultWorkDir).match(/始终用中文回复/g) ?? []).length, 1);
    assert.equal(db2.getConversation("hall")?.title, "历史协作记录");
    db2.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("V2 SQLite migration deletes empty legacy hall conversation cleanly", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-v2-empty-hall-"));
  const dbPath = path.join(dir, "hub.sqlite3");
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      is_hall INTEGER NOT NULL DEFAULT 0,
      is_pinned INTEGER NOT NULL DEFAULT 0,
      work_dir TEXT NOT NULL,
      active_agents_json TEXT NOT NULL DEFAULT '["doubao","workbuddy"]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);
  rawDb
    .prepare("INSERT INTO conversations VALUES ('hall', '日常协作大厅', 1, 1, ?, '[\"doubao\"]', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')")
    .run(dir);
  rawDb.close();

  try {
    const db = new HubDb(dbPath, dir);
    assert.equal(db.getConversation("hall"), null);
    assert.equal(db.listConversations().length, 0);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("V2 HTTP integration: upload parseMeta, Office preview/media, git-diff, streaming terminal, and prompt tail preservation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-v2-http-"));
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, "main.ts"), "export const x = 1;\n", "utf8");
  await initGitRepo(workDir);
  fs.writeFileSync(path.join(workDir, "main.ts"), "export const x = 2;\n", "utf8");

  let capturedForeignPrompt = "";
  const mockGemini: CliAdapter = {
    id: "gemini",
    listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
    run: async ({ prompt, onEvent }) => {
      capturedForeignPrompt = prompt;
      onEvent({ type: "done", finalText: "已收到附件和Diff" });
    },
  };

  const hub = createHubServer({
    dataDir: path.join(dir, "data"),
    defaultWorkDir: workDir,
    adapterResolver: (id) => (id === "gemini" ? mockGemini : null),
  });
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", () => resolve()));
  const port = (hub.server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const conv = hub.db.createConversation({ title: "全链路集成测试", workDir });

    // 1. GET /api/conversations/:id/git-diff returns main working tree diff
    const gdRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/git-diff`);
    assert.equal(gdRes.status, 200);
    const gdBody = (await gdRes.json()) as { isGitRepo: boolean; clean: boolean; rawDiff: string };
    assert.equal(gdBody.isGitRepo, true);
    assert.equal(gdBody.clean, false);
    assert.match(gdBody.rawDiff, /\+export const x = 2;/);

    // 2. POST /api/conversations/:id/uploads returns parseMeta for uploaded text doc
    const uploadText = "项目需求说明书：关键指标 QPS 必须超过 50000。\n";
    const upRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/uploads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "spec.md",
        dataBase64: Buffer.from(uploadText, "utf8").toString("base64"),
      }),
    });
    assert.equal(upRes.status, 201);
    const upBody = (await upRes.json()) as { artifact: { id: string }; parseMeta?: { parsed: boolean; chars: number } };
    assert.equal(upBody.parseMeta?.parsed, true);
    assert.ok((upBody.parseMeta?.chars ?? 0) > 10);

    // 3. Seed long history so prompt exceeds budget -> verify tail user prompt, uploaded attachment, and Git Diff are NEVER truncated away!
    for (let i = 0; i < 12; i++) {
      hub.db.insertMessage({
        conversationId: conv.id,
        role: i % 2 === 0 ? "user" : "assistant",
        agentId: i % 2 === 0 ? null : "doubao",
        content: `历史填充段落_${i}：` + "冗余背景信息。".repeat(250),
      });
    }
    hub.powerGate.setBrowserBridgeEnabled(true);
    hub.powerGate.setPower("gemini", "on");
    const ask = await hub.chatEngine.sendUserMessage(conv.id, {
      text: "请结合附件和 Diff 给出最终评审结论_TAIL_SENTINEL",
      targetAgentId: "gemini",
      includeDiff: true,
      attachmentIds: [upBody.artifact.id],
    });
    await ask.done;
    assert.match(capturedForeignPrompt, /QPS 必须超过 50000/);
    assert.match(capturedForeignPrompt, /\+export const x = 2;/);
    assert.match(capturedForeignPrompt, /最终评审结论_TAIL_SENTINEL/);

    // 4. Streaming Terminal endpoints (GET / start / stop)
    const snapIdle = (await (await fetch(`${baseUrl}/api/conversations/${conv.id}/terminal`)).json()) as {
      snapshot: { status: string };
    };
    assert.equal(snapIdle.snapshot.status, "idle");

    const startRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/terminal/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command: "echo TERM_V2_OK" }),
    });
    assert.equal(startRes.status, 200);
    await new Promise((r) => setTimeout(r, 400));

    const snapDone = (await (await fetch(`${baseUrl}/api/conversations/${conv.id}/terminal`)).json()) as {
      snapshot: { status: string; output: string; exitCode: number | null };
    };
    assert.match(snapDone.snapshot.output, /TERM_V2_OK/);

    const stopRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/terminal/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(stopRes.status, 200);
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Smart Auto Verify Gate triggers on edit and delete, and skips read-only Q&A even in a dirty Git repo", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-v2-smart-gate-"));
  const workDir = path.join(dir, "repo");
  fs.mkdirSync(workDir, { recursive: true });

  const countFile = path.join(dir, "gate-runs.txt");
  fs.writeFileSync(
    path.join(workDir, "verify.js"),
    `const fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(countFile)}, "1\\n"); console.log("SMART_GATE_OK");\n`,
    "utf8"
  );
  fs.writeFileSync(path.join(workDir, "app.ts"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(path.join(workDir, "obsolete.txt"), "delete me\n", "utf8");
  await initGitRepo(workDir);

  let mode: "edit" | "qa" | "delete" = "edit";
  const mockDoubao: CliAdapter = {
    id: "doubao",
    listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
    run: async ({ cwd, onEvent }) => {
      if (mode === "edit") {
        fs.writeFileSync(path.join(cwd, "app.ts"), "export const v = 222;\n", "utf8");
      } else if (mode === "delete") {
        fs.unlinkSync(path.join(cwd, "obsolete.txt"));
      }
      onEvent({ type: "done", finalText: `done:${mode}` });
    },
  };

  const cfgPath = path.join(dir, "config.json");
  const gate = new PowerGate(cfgPath, loadConfig(cfgPath));
  gate.setPower("doubao", "on");
  const db = new HubDb(path.join(dir, "hub.sqlite3"), workDir);
  const events = new EventBus();
  const engine = new ChatEngine({
    db,
    powerGate: gate,
    events,
    uploadsRoot: path.join(dir, "uploads"),
    runsDir: path.join(dir, "runs"),
    adapterResolver: (id) => (id === "doubao" ? mockDoubao : null),
  });

  const readGateRunCount = () =>
    fs.existsSync(countFile) ? fs.readFileSync(countFile, "utf8").trim().split(/\r?\n/).filter(Boolean).length : 0;

  try {
    const proj = db.createProject({ name: "SmartGateRepo", workDir, verifyCommand: "node verify.js" });
    const conv = db.createConversation({ title: "智能门禁", workDir, projectId: proj.id, primaryWorker: "doubao" });

    // (a) Turn that edits a file triggers verify gate (and leaves Git repo dirty)
    mode = "edit";
    const [editMsg] = await (await engine.sendUserMessage(conv.id, { text: "修改 app.ts" })).done;
    assert.equal(editMsg.verifyGate?.passed, true);
    assert.match(editMsg.verifyGate?.output ?? "", /SMART_GATE_OK/);
    assert.equal(readGateRunCount(), 1);

    // (b) Subsequent read-only Q&A turn in the SAME dirty Git repo must NOT re-trigger verify gate!
    mode = "qa";
    const [qaMsg] = await (await engine.sendUserMessage(conv.id, { text: "只读解释 app.ts 的作用" })).done;
    assert.equal(qaMsg.verifyGate, null);
    assert.equal(readGateRunCount(), 1);

    // (c) Turn that deletes a file DOES trigger verify gate!
    mode = "delete";
    const [delMsg] = await (await engine.sendUserMessage(conv.id, { text: "删除 obsolete.txt" })).done;
    assert.equal(delMsg.verifyGate?.passed, true);
    assert.equal(readGateRunCount(), 2);
  } finally {
    events.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Per-conversation mutex serializes rapid concurrent double steerConversation and overlapping sendUserMessage without adapter collision", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-v2-steer-mutex-"));
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir, { recursive: true });

  let inFlight = 0;
  let maxInFlight = 0;
  let runSeq = 0;
  const runLogs: Array<{ seq: number; aborted: boolean; prompt: string }> = [];

  let firstStartedResolve!: () => void;
  const firstStarted = new Promise<void>((r) => {
    firstStartedResolve = r;
  });

  const mockWb: CliAdapter = {
    id: "workbuddy",
    listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
    run: async ({ prompt, signal, onEvent }) => {
      const seq = ++runSeq;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const entry = { seq, aborted: false, prompt };
      runLogs.push(entry);

      try {
        onEvent({ type: "delta", text: `turn-${seq} running...` });
        if (seq === 1) firstStartedResolve();
        // Hold turns open briefly so concurrent steer/send calls collide if unserialized
        const holdMs = seq === 1 || seq === 2 || seq === 4 ? 1500 : 40;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (!signal.aborted) {
              onEvent({ type: "delta", text: " done" });
              onEvent({ type: "done", finalText: `turn-${seq} running... done` });
            }
            resolve();
          }, holdMs);
          signal.addEventListener(
            "abort",
            () => {
              entry.aborted = true;
              clearTimeout(timer);
              resolve();
            },
            { once: true }
          );
        });
      } finally {
        inFlight -= 1;
      }
    },
  };

  const cfgPath = path.join(dir, "config.json");
  const gate = new PowerGate(cfgPath, loadConfig(cfgPath));
  gate.setPower("workbuddy", "on");
  const db = new HubDb(path.join(dir, "hub.sqlite3"), workDir);
  const events = new EventBus();
  const engine = new ChatEngine({
    db,
    powerGate: gate,
    events,
    uploadsRoot: path.join(dir, "uploads"),
    runsDir: path.join(dir, "runs"),
    adapterResolver: (id) => (id === "workbuddy" ? mockWb : null),
  });

  try {
    const conv = db.createConversation({ title: "并发插话互斥测试", workDir, primaryWorker: "workbuddy" });

    // 1. Start slow Turn 1
    const turn1 = await engine.sendUserMessage(conv.id, { text: "初始长任务" });
    await firstStarted;

    // 2. Fire TWO concurrent steerConversation calls rapidly without awaiting the first
    const [steerA, steerB] = await Promise.all([
      engine.steerConversation(conv.id, { text: "第一次快速纠偏_A" }),
      engine.steerConversation(conv.id, { text: "第二次快速纠偏_B" }),
    ]);

    await Promise.all([turn1.done, steerA.done, steerB.done]);

    assert.equal(maxInFlight, 1, "same-agent turns must NEVER overlap concurrently");
    assert.equal(steerA.steered, true);
    assert.equal(steerB.steered, true);
    // steerA interrupts turn1; steerB interrupts turn2 (NEVER double-interrupting turn1!)
    assert.equal(steerA.interruptedMessageIds.length, 1);
    assert.equal(steerB.interruptedMessageIds.length, 1);
    assert.notEqual(steerA.interruptedMessageIds[0], steerB.interruptedMessageIds[0]);
    assert.equal(runLogs[0].aborted, true);
    assert.equal(runLogs[1].aborted, true);
    assert.equal(runLogs[2].aborted, false);
    assert.match(runLogs[2].prompt, /第二次快速纠偏_B/);

    // 3. Overlapping sendUserMessage on the same running agent aborts previous cleanly with zero overlap
    const slowSend = await engine.sendUserMessage(conv.id, { text: "普通发送_会被覆盖" });
    await new Promise((r) => setTimeout(r, 30));
    const overrideSend = await engine.sendUserMessage(conv.id, { text: "普通发送_最新覆盖" });
    await Promise.all([slowSend.done, overrideSend.done]);

    assert.equal(maxInFlight, 1, "overlapping sendUserMessage must NOT run two same-agent turns concurrently");
    assert.equal(runLogs[3].aborted, true);
    assert.equal(runLogs[4].aborted, false);
    const allMsgs = db.listMessages(conv.id);
    assert.equal(allMsgs.some((m) => m.status === "running"), false, "no message should stay stuck in running");
    assert.equal(
      allMsgs.some((m) => m.role === "assistant" && m.status === "done" && m.content.includes("turn-5 running... done")),
      true
    );
  } finally {
    events.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
