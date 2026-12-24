import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CliAdapter } from "../server/adapters/types.ts";
import { ChatEngine } from "../server/chatEngine.ts";
import { loadConfig } from "../server/config.ts";
import { HubDb } from "../server/db.ts";
import { EventBus } from "../server/events.ts";
import { HeartbeatService, computeStalledTasks } from "../server/heartbeat.ts";
import { createHubServer } from "../server/index.ts";
import { cleanPolishOutput, polishText } from "../server/polish.ts";
import { AgentPowerOffError, PowerGate } from "../server/powerGate.ts";
import type { AgentId, HubEvent, LedgerTask } from "../server/types.ts";

function setupEnv(adapters: Partial<Record<AgentId, CliAdapter>>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-ledger-"));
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
  const notifications: Array<{ title: string; body: string }> = [];
  const heartbeat = new HeartbeatService({
    db,
    powerGate: gate,
    events,
    chatEngine,
    desktopNotify: (title, body) => {
      notifications.push({ title, body });
    },
  });
  return {
    dir,
    workDir,
    db,
    gate,
    events,
    chatEngine,
    heartbeat,
    notifications,
    cleanup: () => {
      heartbeat.stop();
      events.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("HubDb ledger_tasks CRUD, kv_meta persistence & stalled detection", () => {
  const env = setupEnv({});
  try {
    const oldTs = new Date(Date.now() - 26 * 3600_000).toISOString();
    const freshTs = new Date(Date.now() - 2 * 3600_000).toISOString();
    const futureSnooze = new Date(Date.now() + 12 * 3600_000).toISOString();

    const t1 = env.db.insertLedgerTask({
      title: "测试高音降调模型",
      conversationId: "hall",
      assignee: "doubao",
      nextAction: "先跑原调/降二两版试听",
      staleAfterHours: 18,
      lastTouchedAt: oldTs,
    });
    const t2 = env.db.insertLedgerTask({
      title: "整理语音素材清单",
      conversationId: "hall",
      assignee: "workbuddy",
      staleAfterHours: 18,
      lastTouchedAt: freshTs,
    });
    const t3 = env.db.insertLedgerTask({
      title: "已推迟到明天的事",
      conversationId: "hall",
      staleAfterHours: 18,
      lastTouchedAt: oldTs,
      snoozedUntil: futureSnooze,
    });
    const t4 = env.db.insertLedgerTask({
      title: "已经做完的事",
      status: "done",
      staleAfterHours: 18,
      lastTouchedAt: oldTs,
    });

    const all = env.db.listLedgerTasks();
    assert.equal(all.length, 4);

    const stalled = computeStalledTasks(all, Date.now());
    assert.deepEqual(
      stalled.map((t: LedgerTask) => t.id),
      [t1.id]
    );

    const updated = env.db.updateLedgerTask(t2.id, { status: "stuck", blocker: "缺少干声样本" });
    assert.equal(updated?.status, "stuck");
    assert.equal(updated?.blocker, "缺少干声样本");

    // Stuck tasks always count as needing attention in stalled list
    const stalledAfter = computeStalledTasks(env.db.listLedgerTasks(), Date.now());
    assert.ok(stalledAfter.some((t: LedgerTask) => t.id === t2.id));

    env.db.setMeta("last_tick_at", "2026-12-24T00:00:00.000Z");
    assert.equal(env.db.getMeta("last_tick_at"), "2026-12-24T00:00:00.000Z");

    env.db.deleteLedgerTask(t3.id);
    env.db.deleteLedgerTask(t4.id);
    assert.equal(env.db.listLedgerTasks().length, 2);
  } finally {
    env.cleanup();
  }
});

test("polishText honors PowerGate, strips stray wrappers, preserves @mentions and uses warm sessionKey for WorkBuddy", async () => {
  const seenOpts: Array<{ prompt: string; sessionKey?: string; capability: string }> = [];
  const makeAdapter = (id: AgentId, reply: string): CliAdapter => ({
    id,
    listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
    run: async (opts) => {
      seenOpts.push({ prompt: opts.prompt, sessionKey: opts.sessionKey, capability: opts.capability });
      opts.onEvent({ type: "done", finalText: reply });
    },
  });

  const env = setupEnv({
    doubao: makeAdapter("doubao", "「@Gemini 开机自启，唤醒即补跑，顺便帮我看下方案。」"),
    workbuddy: makeAdapter("workbuddy", "润色后：\n目标：验证高音降调推理\n期望：输出三版对比"),
  });

  try {
    assert.equal(cleanPolishOutput("「你好世界」"), "你好世界");
    assert.equal(cleanPolishOutput("润色结果：\n测试一下"), "测试一下");

    // 1. Clean polish via Doubao
    const res1 = await polishText(
      {
        powerGate: env.gate,
        adapterResolver: (id) =>
          id === "doubao"
            ? makeAdapter("doubao", "「@Gemini 开机自启，唤醒即补跑，顺便帮我看下方案。」")
            : null,
        workDir: env.workDir,
        runsDir: path.join(env.dir, "runs"),
      },
      { text: "@Gemini 开机自启唤醒即不跑顺便帮我看下方案", mode: "clean", engine: "doubao" }
    );
    assert.equal(res1.polished, "@Gemini 开机自启，唤醒即补跑，顺便帮我看下方案。");
    assert.equal(res1.engine, "doubao");
    assert.equal(seenOpts[0].capability, "chat_only");

    // 2. Expand polish via WorkBuddy uses warm sessionKey
    const res2 = await polishText(
      {
        powerGate: env.gate,
        adapterResolver: (id) =>
          id === "workbuddy"
            ? makeAdapter("workbuddy", "润色后：\n目标：验证高音降调推理\n期望：输出三版对比")
            : null,
        workDir: env.workDir,
        runsDir: path.join(env.dir, "runs"),
      },
      { text: "我想测高音降调", mode: "expand", engine: "workbuddy" }
    );
    assert.equal(res2.polished, "目标：验证高音降调推理\n期望：输出三版对比");
    assert.equal(seenOpts[1].sessionKey, "polish:workbuddy");

    // 3. Rejects powered-off / locked foreign AI without waking it
    await assert.rejects(
      () =>
        polishText(
          {
            powerGate: env.gate,
            adapterResolver: () => null,
            workDir: env.workDir,
            runsDir: path.join(env.dir, "runs"),
          },
          { text: "测试", mode: "clean", engine: "gemini" }
        ),
      AgentPowerOffError
    );
  } finally {
    env.cleanup();
  }
});

test("HeartbeatService detects wake-up gap, builds briefing, notifies desktop, extracts tasks & clarifies today's focus", async () => {
  let calledForeign = false;
  const env = setupEnv({
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ prompt, onEvent }) => {
        if (prompt.includes("任务提炼")) {
          onEvent({
            type: "done",
            finalText:
              '```json\n[{"title":"补录高音验证集","assignee":"user","nextAction":"挑3句高音干声放进目录"},{"title":"测试高音降调模型","assignee":"doubao","nextAction":"重复项应去重"}]\n```',
          });
        } else {
          onEvent({
            type: "done",
            finalText: "今天建议先做这 3 件事：\n1. 先跑高音降调试听（5分钟）\n2. 补录3句干声\n3. 选定最终方案",
          });
        }
      },
    },
    gemini: {
      id: "gemini",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async () => {
        calledForeign = true;
      },
    },
  });

  try {
    const oldTs = new Date(Date.now() - 28 * 3600_000).toISOString();
    env.db.insertLedgerTask({
      title: "测试高音降调模型",
      conversationId: "hall",
      assignee: "doubao",
      nextAction: "先跑降二推理试听",
      staleAfterHours: 18,
      lastTouchedAt: oldTs,
    });
    env.db.insertMessage({ conversationId: "hall", role: "user", content: "明天别忘了补录高音验证集" });

    // Simulate wake-up after sleep (> 5 min gap)
    const briefing = await env.heartbeat.generateBriefing("wake", { notify: true, useAiSummary: false });
    assert.equal(briefing.reason, "wake");
    assert.equal(briefing.stalledCount, 1);
    assert.equal(briefing.openCount, 1);
    assert.equal(env.notifications.length, 1);
    assert.ok(env.notifications[0].title.includes("早报") || env.notifications[0].title.includes("提醒"));
    assert.equal(calledForeign, false);

    // Extract tasks from conversation (deduplicates existing title!)
    const extracted = await env.heartbeat.extractTasksFromConversation("hall");
    assert.equal(extracted.created.length, 1);
    assert.equal(extracted.created[0].title, "补录高音验证集");

    // Clarify today's focus posts a proactive guidance message in hall
    const clarifyRes = await env.heartbeat.clarifyTodayFocus("hall");
    assert.equal(clarifyRes.posted, true);
    const msgs = env.db.listMessages("hall");
    assert.ok(msgs.some((m) => m.isProactive && m.content.includes("今天建议先做")));
    assert.equal(calledForeign, false);
  } finally {
    env.cleanup();
  }
});

test("HTTP endpoints for /api/polish, /api/ledger/* and /api/briefing/* work end-to-end", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-http-ledger-"));
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const prevNoOsNotify = process.env.HUB_DISABLE_OS_NOTIFY;
  process.env.HUB_DISABLE_OS_NOTIFY = "1";

  const hub = createHubServer({
    dataDir: path.join(dir, "data"),
    defaultWorkDir: workDir,
    port: 0,
    adapterResolver: (id) => ({
      id,
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ onEvent }) => {
        onEvent({ type: "done", finalText: "开机自启，唤醒即补跑，顺便帮我看看。" });
      },
    }),
  });

  hub.powerGate.setPower("doubao", "on");
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", () => resolve()));
  const addr = hub.server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  const req = async <T = unknown>(p: string, method = "GET", body?: unknown): Promise<{ status: number; data: T }> => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json()) as T;
    return { status: res.status, data };
  };

  try {
    // 1. Polish endpoint
    const pRes = await req<{ polished: string; engine: string }>("/api/polish", "POST", {
      text: "开机自启唤醒即不跑顺便帮我看看",
      mode: "clean",
      engine: "doubao",
    });
    assert.equal(pRes.status, 200);
    assert.equal(pRes.data.polished, "开机自启，唤醒即补跑，顺便帮我看看。");

    // 2. Create, snooze, resume & list ledger tasks
    const cRes = await req<{ item: LedgerTask }>("/api/ledger", "POST", {
      title: "验证唤醒早报功能",
      conversationId: "hall",
      assignee: "doubao",
      nextAction: "打开网页检查顶部卡片",
    });
    assert.equal(cRes.status, 201);
    const taskId = cRes.data.item.id;

    const sRes = await req<{ item: LedgerTask }>(`/api/ledger/${taskId}/snooze`, "POST", { hours: 24 });
    assert.equal(sRes.status, 200);
    assert.ok(sRes.data.item.snoozedUntil);

    const rRes = await req<{ item: LedgerTask }>(`/api/ledger/${taskId}/resume`, "POST", {});
    assert.equal(rRes.status, 202);
    assert.equal(rRes.data.item.status, "doing");
    assert.equal(rRes.data.item.snoozedUntil, null);

    // 3. Briefing endpoints
    const bRes = await req<{ briefing: { openCount: number } }>("/api/briefing/refresh", "POST", { useAiSummary: false });
    assert.equal(bRes.status, 200);
    assert.equal(bRes.data.briefing.openCount, 1);

    const dRes = await req<{ briefing: { dismissedAt: string | null } }>("/api/briefing/dismiss", "POST", {});
    assert.equal(dRes.status, 200);
    assert.ok(dRes.data.briefing.dismissedAt);

    // 4. Settings persistence for desktopNotifications & polish defaults
    const patchRes = await req<{ ok: boolean }>("/api/settings", "PATCH", {
      desktopNotifications: false,
      polishEngine: "workbuddy",
      polishMode: "expand",
    });
    assert.equal(patchRes.status, 200);
    const getSet = await req<{ desktopNotifications: boolean; polishEngine: string; polishMode: string }>("/api/settings");
    assert.equal(getSet.data.desktopNotifications, false);
    assert.equal(getSet.data.polishEngine, "workbuddy");
    assert.equal(getSet.data.polishMode, "expand");

    // Verify HubEvent union compiles cleanly
    const evCheck: HubEvent = { type: "notify", title: "t", body: "b", kind: "briefing" };
    assert.equal(evCheck.type, "notify");
  } finally {
    if (prevNoOsNotify === undefined) delete process.env.HUB_DISABLE_OS_NOTIFY;
    else process.env.HUB_DISABLE_OS_NOTIFY = prevNoOsNotify;
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
