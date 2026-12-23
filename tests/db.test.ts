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

test("HubDb seeds pinned hall conversation on init and prevents deleting hall", () => {
  const { db, cleanup } = makeTempDb();
  try {
    const list = db.listConversations();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, "hall");
    assert.equal(list[0].title, "日常协作大厅");
    assert.equal(list[0].isHall, true);
    assert.equal(list[0].isPinned, true);
    assert.throws(() => db.deleteConversation("hall"), /大厅/);
  } finally {
    cleanup();
  }
});

test("HubDb orders hall first, then user-pinned topics, then recent topics", () => {
  const { db, cleanup } = makeTempDb();
  try {
    const t1 = db.createConversation({ title: "普通话题1", workDir: "D:\\work\\openclaw-hub" });
    const t2 = db.createConversation({ title: "置顶历史话题", workDir: "D:\\work\\openclaw-hub", isPinned: true });
    const t3 = db.createConversation({ title: "最新话题", workDir: "D:\\work\\openclaw-hub" });
    db.updateConversation(t3.id, { updatedAt: "2099-01-01T00:00:00.000Z" });

    const ids = db.listConversations().map((c) => c.id);
    assert.deepEqual(ids, ["hall", t2.id, t3.id, t1.id]);
  } finally {
    cleanup();
  }
});

test("HubDb stores and retrieves messages, artifacts, memories, tasks, and hall archives", () => {
  const { db, cleanup } = makeTempDb();
  try {
    const topic = db.createConversation({
      title: "课设汇报",
      workDir: "D:\\work\\openclaw-hub",
      parentConversationId: "hall",
      branchSummary: "继承自日常协作大厅的前情摘要",
    });
    assert.equal(topic.parentConversationId, "hall");
    assert.equal(topic.branchSummary, "继承自日常协作大厅的前情摘要");

    const userMsg = db.insertMessage({
      conversationId: topic.id,
      role: "user",
      content: "帮我检查脚本",
      sourceChannel: "web",
      isInterject: true,
    });
    const aiMsg = db.insertMessage({
      conversationId: topic.id,
      role: "assistant",
      agentId: "workbuddy",
      model: "hy4flash-free",
      capability: "work_chat",
      status: "running",
      content: "正在检查",
      thinking: "先看端口监听逻辑",
      quoteMessageId: userMsg.id,
    });
    db.updateMessage(aiMsg.id, { status: "done", content: "检查完成", durationMs: 1230 });

    const msgs = db.listMessages(topic.id);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].isInterject, true);
    assert.equal(msgs[1].thinking, "先看端口监听逻辑");
    assert.equal(msgs[1].quoteMessageId, userMsg.id);
    assert.equal(msgs[1].status, "done");
    assert.equal(msgs[1].durationMs, 1230);

    const art = db.insertArtifact({
      conversationId: topic.id,
      messageId: aiMsg.id,
      path: "D:\\work\\openclaw-hub\\HANDOFF.md",
      name: "HANDOFF.md",
      mime: "text/markdown",
      size: 4096,
      kind: "output",
    });
    assert.equal(db.listArtifacts(topic.id).length, 1);
    assert.equal(db.getArtifact(art.id)?.name, "HANDOFF.md");

    const memGlobal = db.insertMemory({ scope: "global", content: "所有文件存放在 D:\\work" });
    const memTopic = db.insertMemory({ scope: "conversation", conversationId: topic.id, content: "优先用免费模型" });
    assert.equal(db.listMemories(topic.id).length, 2);
    db.deleteMemory(memGlobal.id);
    assert.equal(db.listMemories(topic.id).map((m) => m.id).includes(memTopic.id), true);

    const task = db.insertTask({
      conversationId: topic.id,
      messageId: aiMsg.id,
      agentId: "workbuddy",
      title: "运行 tsc --noEmit",
      status: "running",
    });
    db.updateTask(task.id, { status: "done", finishedAt: new Date().toISOString() });
    assert.equal(db.listTasks(topic.id)[0].status, "done");

    db.insertHallArchive(userMsg.id, topic.id, "课设汇报");
    assert.equal(db.getLatestHallArchive()?.targetConversationId, topic.id);
  } finally {
    cleanup();
  }
});
