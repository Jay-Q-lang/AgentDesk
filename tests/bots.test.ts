import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BotManager } from "../server/bots.ts";
import { ChatEngine } from "../server/chatEngine.ts";
import { loadConfig } from "../server/config.ts";
import { HubDb } from "../server/db.ts";
import { EventBus } from "../server/events.ts";
import { PowerGate } from "../server/powerGate.ts";
import { ProjectMemoryStore } from "../server/projectMemory.ts";
import type { CliAdapter } from "../server/adapters/types.ts";
import type { AgentId } from "../server/types.ts";

function setupBotEnv(adapters: Partial<Record<AgentId, CliAdapter>>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-bots-"));
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const cfgPath = path.join(dir, "config.json");
  const cfg = loadConfig(cfgPath);
  const gate = new PowerGate(cfgPath, cfg);
  gate.setPower("doubao", "on");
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
  const projectMemory = new ProjectMemoryStore(path.join(dir, "project-memories"));
  const bots = new BotManager({
    botsRoot: path.join(dir, "bots"),
    db,
    powerGate: gate,
    events: bus,
    chatEngine: chat,
    projectMemory,
  });
  return {
    dir,
    workDir,
    db,
    gate,
    bots,
    projectMemory,
    cleanup: () => {
      bots.stopScheduler();
      bus.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("BotManager persists SOUL.md + MEMORY.md, auto-appends bot-memory, stays silent on scheduled NO_ACTION, and blocks foreign/OFF agents", async () => {
  let mode: "report" | "no_action" = "report";
  const env = setupBotEnv({
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ onEvent }) => {
        if (mode === "no_action") {
          onEvent({ type: "done", finalText: "NO_ACTION" });
          return;
        }
        onEvent({
          type: "done",
          finalText: "发现 1 处 TODO 未清理。\n```bot-memory\n已记录项目偏好：严格检查 TODO\n```",
        });
      },
    },
  });

  try {
    // Foreign agents must be refused
    assert.throws(
      () =>
        env.bots.createBot({
          name: "禁止国外Bot",
          agentId: "gemini" as never,
          workDir: env.workDir,
        }),
      /仅允许绑定国内干将/
    );

    const created = env.bots.createBot({
      name: "代码巡检官",
      emoji: "🔍",
      agentId: "doubao",
      capability: "chat_only",
      workDir: env.workDir,
      scheduleMinutes: 30,
      soul: "# 巡检规则\n只报真实风险。",
    });
    assert.ok(created.soul.includes("巡检规则"));
    assert.ok(fs.existsSync(path.join(env.dir, "bots", created.id, "SOUL.md")));
    assert.ok(fs.existsSync(path.join(env.dir, "bots", created.id, "MEMORY.md")));

    // Manual run posts to hall and appends bot-memory to MEMORY.md
    const manualRes = await env.bots.runBot(created.id, "manual");
    assert.equal(manualRes.status, "ok");
    assert.equal(manualRes.posted, true);
    assert.ok(manualRes.bot.memory.includes("严格检查 TODO"));
    const msgsAfterManual = env.db.listMessages("hall");
    assert.equal(msgsAfterManual.length, 1);
    assert.ok(msgsAfterManual[0].content.includes("发现 1 处 TODO"));
    assert.ok(!msgsAfterManual[0].content.includes("bot-memory"));

    // Scheduled NO_ACTION stays completely silent (zero new bubbles)
    mode = "no_action";
    const schedRes = await env.bots.runBot(created.id, "schedule");
    assert.equal(schedRes.status, "ok");
    assert.equal(schedRes.posted, false);
    assert.equal(env.db.listMessages("hall").length, 1);

    // Powered-OFF domestic agent is skipped cleanly (never auto-powered-on)
    env.gate.setPower("doubao", "off");
    const offRes = await env.bots.runBot(created.id, "manual");
    assert.equal(offRes.status, "skipped");
    assert.equal(offRes.posted, false);

    // Event trigger + shared ProjectMemoryStore verification
    env.gate.setPower("doubao", "on");
    mode = "report";
    const evBot = env.bots.createBot({
      name: "沙箱事件审查Bot",
      emoji: "🌿",
      agentId: "doubao",
      capability: "chat_only",
      workDir: env.workDir,
      scheduleMinutes: 0,
      triggerEvents: ["worktree_ready"],
    });
    const triggered = await env.bots.handleHubEvent({
      type: "worktree.upsert",
      worktree: {
        id: "wt-1",
        conversationId: "hall",
        agentId: "workbuddy",
        title: "修复登录",
        repoDir: env.workDir,
        worktreePath: env.workDir,
        branch: "hub/workbuddy-fix-1",
        baseBranch: "main",
        status: "active",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
    assert.equal(triggered, 1);
    // Shared project memory received the bot-memory learning!
    const shared = env.projectMemory.read(env.workDir);
    assert.ok(shared.includes("严格检查 TODO"));
    assert.ok(shared.includes("沙箱事件审查Bot"));
    assert.ok(evBot.id);
  } finally {
    env.cleanup();
  }
});
