import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HubDb } from "../server/db.ts";

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-db-"));
  const dbPath = path.join(dir, "hub.sqlite3");
  const db = new HubDb(dbPath);
  return {
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("HubDb starts cleanly without auto-seeding hall and orders pinned tasks before recent tasks", () => {
  const { db, cleanup } = makeTempDb();
  try {
    assert.equal(db.listConversations().length, 0);
    assert.equal(db.getMeta("v2_migrated"), "1");

    const t1 = db.createConversation({ title: "普通任务1", workDir: "D:\\work\\openclaw-hub" });
    const t2 = db.createConversation({ title: "置顶任务", workDir: "D:\\work\\openclaw-hub", isPinned: true });
    const t3 = db.createConversation({ title: "最新任务", workDir: "D:\\work\\openclaw-hub", primaryWorker: "workbuddy" });
    db.updateConversation(t3.id, { updatedAt: "2099-01-01T00:00:00.000Z" });

    assert.equal(t1.kind, "quick");
    assert.equal(t1.primaryWorker, "doubao");
    assert.equal(t3.primaryWorker, "workbuddy");

    const ids = db.listConversations().map((c) => c.id);
    assert.deepEqual(ids, [t2.id, t3.id, t1.id]);

    db.deleteConversation(t1.id);
    assert.equal(db.getConversation(t1.id), null);
  } finally {
    cleanup();
  }
});

test("HubDb stores and retrieves projects, task conversations, messages with verifyGate, artifacts, and tasks", () => {
  const { db, cleanup } = makeTempDb();
  try {
    const proj = db.createProject({
      name: "DemoProj",
      workDir: "D:\\work\\openclaw-hub",
      verifyCommand: "npm test",
    });
    assert.equal(proj.verifyCommand, "npm test");

    const taskConv = db.createConversation({
      title: "课设汇报",
      projectId: proj.id,
      workDir: proj.workDir,
      primaryWorker: "workbuddy",
    });
    assert.equal(taskConv.kind, "task");
    assert.equal(taskConv.primaryWorker, "workbuddy");

    const userMsg = db.insertMessage({
      conversationId: taskConv.id,
      role: "user",
      content: "帮我检查脚本",
      sourceChannel: "web",
      isInterject: true,
    });
    const aiMsg = db.insertMessage({
      conversationId: taskConv.id,
      role: "assistant",
      agentId: "workbuddy",
      model: "hy4flash-free",
      capability: "work_chat",
      status: "running",
      content: "正在检查",
      thinking: "先看端口监听逻辑",
      quoteMessageId: userMsg.id,
    });
    db.updateMessage(aiMsg.id, {
      status: "done",
      content: "检查完成",
      durationMs: 1230,
      verifyGate: {
        command: "npm test",
        passed: true,
        exitCode: 0,
        durationMs: 310,
        output: "all tests passed",
      },
    });

    const msgs = db.listMessages(taskConv.id);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].isInterject, true);
    assert.equal(msgs[1].thinking, "先看端口监听逻辑");
    assert.equal(msgs[1].quoteMessageId, userMsg.id);
    assert.equal(msgs[1].status, "done");
    assert.equal(msgs[1].durationMs, 1230);
    assert.equal(msgs[1].verifyGate?.passed, true);
    assert.equal(msgs[1].verifyGate?.exitCode, 0);

    const art = db.insertArtifact({
      conversationId: taskConv.id,
      messageId: aiMsg.id,
      path: "D:\\work\\openclaw-hub\\HANDOFF.md",
      name: "HANDOFF.md",
      mime: "text/markdown",
      size: 4096,
      kind: "output",
    });
    assert.equal(db.listArtifacts(taskConv.id).length, 1);
    assert.equal(db.getArtifact(art.id)?.name, "HANDOFF.md");

    const task = db.insertTask({
      conversationId: taskConv.id,
      messageId: aiMsg.id,
      agentId: "workbuddy",
      title: "运行 tsc --noEmit",
      status: "running",
    });
    db.updateTask(task.id, { status: "done", finishedAt: new Date().toISOString() });
    assert.equal(db.listTasks(taskConv.id)[0].status, "done");
  } finally {
    cleanup();
  }
});
