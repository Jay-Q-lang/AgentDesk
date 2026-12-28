import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyMemoryTidyOps,
  BotSuggestionStore,
  buildMemoryTidyPrompt,
  isDuplicateSuggestionTitle,
  isProtectedMemoryLine,
  numberAndHashMemory,
  parseBotSuggestions,
  parseMemoryTidyOps,
  TIDY_UP_OPS_MAX_LOSS,
} from "../server/botSuggestions.ts";
import { BotManager } from "../server/bots.ts";
import { ChatEngine } from "../server/chatEngine.ts";
import { loadConfig } from "../server/config.ts";
import { HubDb } from "../server/db.ts";
import { EventBus } from "../server/events.ts";
import { PowerGate } from "../server/powerGate.ts";
import { ProjectMemoryStore } from "../server/projectMemory.ts";
import type { CliAdapter } from "../server/adapters/types.ts";
import type { AgentId, HubEvent, StandingBot } from "../server/types.ts";

function makeStandingBot(overrides: Partial<StandingBot> = {}): StandingBot {
  const ts = new Date().toISOString();
  return {
    id: "bot-test1",
    name: "代码巡检官",
    emoji: "🔍",
    description: "巡检代码",
    agentId: "doubao",
    capability: "chat_only",
    conversationId: "hall",
    workDir: path.join(os.tmpdir(), "demo-repo"),
    scheduleMinutes: 60,
    triggerEvents: [],
    enabled: true,
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  };
}

function setupBotEnv(adapters: Partial<Record<AgentId, CliAdapter>>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-botsug-"));
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const cfgPath = path.join(dir, "config.json");
  const cfg = loadConfig(cfgPath);
  const gate = new PowerGate(cfgPath, cfg);
  gate.setPower("doubao", "on");
  const db = new HubDb(path.join(dir, "hub.sqlite3"), workDir);
  const bus = new EventBus();
  const capturedEvents: HubEvent[] = [];
  const unsub = bus.onEvent((ev) => capturedEvents.push(ev));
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
    bus,
    capturedEvents,
    bots,
    cleanup: () => {
      unsub();
      bots.stopScheduler();
      bus.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("parseBotSuggestions handles array, object, trailing commas, invalid JSON, and strips blocks cleanly", () => {
  const rawArray = [
    "巡检完成，发现两项可优化点：",
    "```bot-suggestions",
    "[",
    '  {"title": "清理残留 console.log", "why": "生产代码不应保留调试打印", "ask": "删除 server/auth.ts 中的调试日志", "link": "server/auth.ts"},',
    '  {"title": "补充登录重试单测", "why": "缺少超时分支覆盖", "ask": "在 tests/auth.test.ts 添加超时重试测试",},',
    "]",
    "```",
    "以上建议已归档。",
  ].join("\n");

  const parsed1 = parseBotSuggestions(rawArray);
  assert.equal(parsed1.suggestions.length, 2);
  assert.equal(parsed1.suggestions[0].title, "清理残留 console.log");
  assert.equal(parsed1.suggestions[0].link, "server/auth.ts");
  assert.equal(parsed1.suggestions[1].link, null);
  assert.ok(!parsed1.stripped.includes("bot-suggestions"));
  assert.ok(parsed1.stripped.includes("巡检完成"));
  assert.ok(parsed1.stripped.includes("以上建议已归档"));

  const rawObj = [
    "```bot-suggestions",
    '{"suggestions": [{"title": "修复空指针", "why": "user 可能为 null", "ask": "加可选链判断"}]}',
    "```",
  ].join("\n");
  const parsed2 = parseBotSuggestions(rawObj);
  assert.equal(parsed2.suggestions.length, 1);
  assert.equal(parsed2.suggestions[0].title, "修复空指针");
  assert.equal(parsed2.stripped, "");

  const rawInvalid = "正文保留\n```bot-suggestions\n{not valid json at all\n```";
  const parsed3 = parseBotSuggestions(rawInvalid);
  assert.equal(parsed3.suggestions.length, 0);
  assert.equal(parsed3.stripped, "正文保留");
});

test("BotSuggestionStore persists atomically, deduplicates exact/fuzzy against open & dismissed, and builds history prompt", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-sug-store-"));
  try {
    const bot = makeStandingBot({ workDir: path.join(dir, "repo-a") });
    const store = new BotSuggestionStore(dir);

    // Cap at 3 per call + sanitize
    const added = store.addSuggestions(bot, [
      {
        title: "清理 server/auth.ts 中残留的 TODO 注释",
        why: "影响代码可读性",
        ask: "逐条核对并清理 server/auth.ts 里的 TODO",
        link: "server/auth.ts",
      },
      {
        title: "补充支付回调幂等性单元测试",
        why: "防止重复入账",
        ask: "新增支付回调重复推送测试用例",
      },
      {
        title: "升级过期的依赖包 lodash",
        why: "存在已知安全告警",
        ask: "升级 lodash 并跑全量测试",
      },
      {
        title: "第四条应被单次上限 3 条截断",
        why: "超过上限",
        ask: "不会写入",
      },
    ]);
    assert.equal(added.length, 3);
    assert.ok(fs.existsSync(path.join(dir, "suggestions.json")));

    // Duplicate against open (exact & fuzzy rewording) must be skipped
    const dupAttempt = store.addSuggestions(bot, [
      {
        title: "清理 server/auth.ts 里残留 TODO 注释！",
        why: "换种说法再提一次",
        ask: "清理 TODO",
      },
    ]);
    assert.equal(dupAttempt.length, 0);
    assert.equal(
      isDuplicateSuggestionTitle(
        "清理 server/auth.ts 中残留的 TODO 注释",
        "清理 server/auth.ts 里残留 TODO 注释！"
      ),
      true
    );

    // Dismiss one and start another
    const dismissed = store.updateStatus(added[0].id, "dismissed", { dismissReason: "暂不处理" });
    assert.equal(dismissed?.status, "dismissed");
    assert.equal(dismissed?.dismissReason, "暂不处理");

    const started = store.updateStatus(added[1].id, "started", { orchestrationId: "orch-42" });
    assert.equal(started?.status, "started");
    assert.equal(started?.orchestrationId, "orch-42");

    // Reload from disk and verify persistence + dismissed dedup still holds!
    const reloaded = new BotSuggestionStore(dir);
    assert.equal(reloaded.list().length, 3);
    assert.equal(reloaded.list({ status: "open" }).length, 1);
    assert.equal(reloaded.list({ status: "started" }).length, 1);
    assert.equal(reloaded.list({ status: "dismissed" }).length, 1);

    // Even a different bot on the same workDir cannot re-add the dismissed suggestion!
    const siblingBot = makeStandingBot({ id: "bot-other", workDir: bot.workDir });
    const reAddDismissed = reloaded.addSuggestions(siblingBot, [
      {
        title: "清理 server/auth.ts 残留的 TODO 注释",
        why: "再次尝试提出已忽略项",
        ask: "清理 TODO",
      },
    ]);
    assert.equal(reAddDismissed.length, 0);

    // Verify history prompt block structure
    const historyBlock = reloaded.buildHistoryPromptBlock(bot.id, bot.workDir);
    assert.ok(historyBlock.includes("history.open"));
    assert.ok(historyBlock.includes("history.started"));
    assert.ok(historyBlock.includes("history.dismissed"));
    assert.ok(historyBlock.includes("升级过期的依赖包 lodash"));
    assert.ok(historyBlock.includes("补充支付回调幂等性单元测试"));
    assert.ok(historyBlock.includes("清理 server/auth.ts 中残留的 TODO 注释"));
    assert.ok(historyBlock.includes("暂不处理"));

    // Remove works and persists
    assert.equal(reloaded.remove(added[2].id), true);
    assert.equal(reloaded.remove("non-existent"), false);
    const reloaded2 = new BotSuggestionStore(dir);
    assert.equal(reloaded2.list().length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Orca MEMORY.md auto-tidy protects owner rules, validates hashes, applies merge/retire/demote, and enforces 25% loss cap", () => {
  assert.equal(TIDY_UP_OPS_MAX_LOSS, 0.25);

  // Protection predicate checks
  assert.equal(isProtectedMemoryLine("# 长期记忆"), true);
  assert.equal(isProtectedMemoryLine(""), true);
  assert.equal(isProtectedMemoryLine("- 创建时间：2026-12-28T00:00:00.000Z"), true);
  assert.equal(isProtectedMemoryLine("- [2026-12-28 10:00] [群主] 绝不修改生产配置"), true);
  assert.equal(isProtectedMemoryLine("- [2026-12-28 10:00] [规则] 提交前必跑单测"), true);
  assert.equal(isProtectedMemoryLine("- [2026-12-28 10:00] [owner] Keep API stable"), true);
  assert.equal(isProtectedMemoryLine("- [2026-12-28 10:00] [锁定] 固定端口 3000"), true);
  assert.equal(isProtectedMemoryLine("- 群主手写的不带时间戳的备忘"), true);
  assert.equal(isProtectedMemoryLine("- [2026-12-28 10:00] 自动巡检发现 auth.ts 有 2 处 TODO"), false);

  const memoryMd = [
    "# 代码巡检官 · 长期记忆 (MEMORY.md)",
    "",
    "- 创建时间：2026-12-01T00:00:00.000Z",
    "- [群主] 严禁自动推送代码到远端",
    "- [2026-12-02 09:00] [规则] 所有数据库变更必须带迁移脚本",
    "- 手动维护的项目约定：优先使用 tsx 运行测试",
    "- [2026-12-10 10:00] 发现 auth.ts 有未清理的 TODO",
    "- [2026-12-11 10:00] 再次确认 auth.ts 仍有未清理的 TODO",
    "- [2026-12-12 10:00] 历史临时调试分支已删除",
    "- [2026-12-13 10:00] 项目使用 Vite 6 构建前端",
    "- [2026-12-14 10:00] 后端使用 SQLite WAL 模式",
    "- [2026-12-15 10:00] 曾出现过一次端口占用已解决",
    "- [2026-12-16 10:00] 建议箱支持一键交给主理人",
    "- [2026-12-17 10:00] WebSocket 心跳间隔 30 秒",
  ].join("\n");

  const { annotated, entries } = numberAndHashMemory(memoryMd);
  assert.equal(entries.filter((e) => e.protected).length, 4);
  assert.equal(entries.filter((e) => !e.protected).length, 8);
  assert.ok(annotated.includes("[保护-不可删改]"));
  assert.ok(annotated.includes("[可整理]"));

  const { prompt, eligibleCount, protectedCount } = buildMemoryTidyPrompt(memoryMd);
  assert.equal(eligibleCount, 8);
  assert.equal(protectedCount, 4);
  assert.ok(prompt.includes("memory-tidy"));
  assert.ok(prompt.includes("最多允许净删减 2 条"));

  const eligible = entries.filter((e) => !e.protected);
  const ownerEntry = entries.find((e) => e.text.includes("[群主]"))!;
  const ruleEntry = entries.find((e) => e.text.includes("[规则]"))!;

  // 1) Valid batch: 1 merge (loss 1) + 1 retire (loss 1) + 1 demote (loss 0) = total loss 2 <= floor(8 * 0.25) = 2
  // Also include a stale hash and an attempted retire on owner/rule protected lines -> must be safely ignored!
  const rawOps = [
    "```memory-tidy",
    JSON.stringify([
      {
        op: "merge",
        lines: [eligible[0].ref, eligible[1].ref],
        replacement: "auth.ts 存在待清理的 TODO（多次巡检确认）",
        reason: "重复条目合并",
      },
      {
        op: "retire",
        lines: [eligible[2].ref, ownerEntry.ref, ruleEntry.ref, "L99#dead"],
        reason: "已过期",
      },
      {
        op: "demote",
        lines: [eligible[5].ref],
        replacement: "曾有端口占用问题已解决",
        reason: "低优先级历史记录",
      },
    ]),
    "```",
  ].join("\n");

  const parsedOps = parseMemoryTidyOps(rawOps);
  assert.equal(parsedOps.length, 3);

  const res = applyMemoryTidyOps(memoryMd, parsedOps);
  assert.equal(res.ok, true);
  assert.equal(res.beforeCount, 8);
  assert.equal(res.afterCount, 6);
  assert.equal(res.appliedOps, 3);
  assert.equal(res.protectedCount, 4);
  assert.ok(res.memory.includes("[群主] 严禁自动推送代码到远端"));
  assert.ok(res.memory.includes("[规则] 所有数据库变更必须带迁移脚本"));
  assert.ok(res.memory.includes("手动维护的项目约定"));
  assert.ok(res.memory.includes("auth.ts 存在待清理的 TODO（多次巡检确认）"));
  assert.ok(!res.memory.includes("历史临时调试分支已删除"));
  assert.ok(res.memory.includes("[归档] 曾有端口占用问题已解决"));

  // 2) Destructive bulk delete (> 25% cap: retiring 3 out of 8) MUST be rejected completely!
  const destructive = applyMemoryTidyOps(memoryMd, [
    { op: "retire", lines: [eligible[0].ref, eligible[1].ref, eligible[2].ref], reason: "恶意大删" },
  ]);
  assert.equal(destructive.ok, false);
  assert.ok(destructive.skippedReason?.includes("25%"));
  assert.equal(destructive.appliedOps, 0);
  assert.equal(destructive.memory, memoryMd);

  // 3) Too few eligible entries (< 4) skips cleanly
  const tinyMem = [
    "# 记忆",
    "- [2026-12-10 10:00] 第一条",
    "- [2026-12-11 10:00] 第二条",
  ].join("\n");
  const tinyRes = applyMemoryTidyOps(tinyMem, [{ op: "retire", lines: ["L2#0000"] }]);
  assert.equal(tinyRes.ok, false);
  assert.ok(tinyRes.skippedReason?.includes("<4"));
});

test("BotManager end-to-end: silent inbox suggestions + notify without chat spam, dismissed dedup across runs, and safe tidyBotMemory", async () => {
  const seenPrompts: string[] = [];
  let mode: "suggest_only" | "re_suggest_dismissed" | "manual_with_sug" | "tidy" = "suggest_only";

  const env = setupBotEnv({
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ prompt, onEvent }) => {
        seenPrompts.push(prompt);
        if (mode === "suggest_only") {
          onEvent({
            type: "done",
            finalText: [
              "NO_ACTION",
              "```bot-suggestions",
              JSON.stringify([
                {
                  title: "清理 server/auth.ts 中的废弃 TODO",
                  why: "残留 TODO 超过两周未处理",
                  ask: "检查并清理 server/auth.ts 中的废弃 TODO，确保单测通过",
                  link: "server/auth.ts",
                },
              ]),
              "```",
            ].join("\n"),
          });
          return;
        }
        if (mode === "re_suggest_dismissed") {
          onEvent({
            type: "done",
            finalText: [
              "```bot-suggestions",
              JSON.stringify([
                {
                  title: "清理 server/auth.ts 里的废弃 TODO",
                  why: "换个说法重新提",
                  ask: "清理 TODO",
                },
                {
                  title: "补充 WebSocket 断线重连测试",
                  why: "断线重连路径暂无测试覆盖",
                  ask: "在 tests/ 下添加重连测试用例",
                  link: "server/events.ts",
                },
              ]),
              "```",
            ].join("\n"),
          });
          return;
        }
        if (mode === "manual_with_sug") {
          onEvent({
            type: "done",
            finalText: [
              "本次手动巡检完成，整体状态良好。",
              "```bot-suggestions",
              JSON.stringify([
                {
                  title: "优化打包产物分块体积",
                  why: "首屏 JS 体积偏大",
                  ask: "在 vite.config.ts 配置 manualChunks",
                  link: "vite.config.ts",
                },
              ]),
              "```",
            ].join("\n"),
          });
          return;
        }
        if (mode === "tidy") {
          // Extract first two eligible refs from the prompt dynamically
          const matches = [...prompt.matchAll(/(L\d+#[0-9a-f]{4}) \[可整理\]/g)].map((m) => m[1]);
          const protectedMatch = /(L\d+#[0-9a-f]{4}) \[保护-不可删改\]/.exec(prompt)?.[1];
          const ops = [
            {
              op: "merge",
              lines: [matches[0], matches[1]],
              replacement: "合并后的高频巡检经验：关注 TODO 与构建体积",
              reason: "合并重复条目",
            },
            ...(protectedMatch
              ? [{ op: "retire", lines: [protectedMatch], reason: "尝试删除保护行应被拦截" }]
              : []),
          ];
          onEvent({
            type: "done",
            finalText: `\`\`\`memory-tidy\n${JSON.stringify(ops)}\n\`\`\``,
          });
        }
      },
    },
  });

  try {
    const bot = env.bots.createBot({
      name: "巡检卫士",
      emoji: "🛡️",
      agentId: "doubao",
      capability: "chat_only",
      workDir: env.workDir,
      scheduleMinutes: 30,
      memory: [
        "# 巡检卫士 · 长期记忆 (MEMORY.md)",
        "",
        "- 创建时间：2026-12-01T00:00:00.000Z",
        "- [群主] 绝不自动提交 git commit",
        "- [2026-12-10 10:00] 巡检发现 auth.ts 有 TODO",
        "- [2026-12-11 10:00] 再次发现 auth.ts 有 TODO",
        "- [2026-12-12 10:00] 前端构建体积值得关注",
        "- [2026-12-13 10:00] 后端 SQLite 正常",
        "- [2026-12-14 10:00] 所有国内干将响应稳定",
      ].join("\n"),
    });

    // 1. Scheduled run with ONLY bot-suggestions -> Inbox card + upsert + notify, ZERO chat bubble!
    const sched1 = await env.bots.runBot(bot.id, "schedule");
    assert.equal(sched1.status, "ok");
    assert.equal(sched1.posted, false);
    assert.equal(sched1.suggestions?.length, 1);
    assert.equal(env.db.listMessages("hall").length, 0);
    assert.ok(sched1.summary.includes("新增 1 条建议"));

    const upsertEv = env.capturedEvents.find((e) => e.type === "bot.suggestion.upsert");
    assert.ok(upsertEv);
    const notifyEv = env.capturedEvents.find((e) => e.type === "notify" && e.kind === "heartbeat");
    assert.ok(notifyEv && notifyEv.type === "notify" && notifyEv.body.includes("建议箱"));

    const sugId = sched1.suggestions![0].id;

    // 2. Dismiss suggestion -> next run prompt includes history.dismissed & dedup blocks re-add!
    const dismissed = env.bots.dismissSuggestion(sugId, "不重要");
    assert.equal(dismissed?.status, "dismissed");

    mode = "re_suggest_dismissed";
    const sched2 = await env.bots.runBot(bot.id, "schedule");
    assert.equal(sched2.status, "ok");
    assert.equal(sched2.posted, false);
    assert.equal(env.db.listMessages("hall").length, 0);
    // Prompt injected dismissed history
    assert.ok(seenPrompts[1].includes("history.dismissed"));
    assert.ok(seenPrompts[1].includes("清理 server/auth.ts 中的废弃 TODO"));
    // Dismissed suggestion was NOT re-added; only the brand new suggestion was accepted!
    assert.equal(sched2.suggestions?.length, 1);
    assert.equal(sched2.suggestions![0].title, "补充 WebSocket 断线重连测试");

    // 3. Manual run strips raw bot-suggestions JSON from chat bubble while saving to inbox
    mode = "manual_with_sug";
    const manual = await env.bots.runBot(bot.id, "manual");
    assert.equal(manual.status, "ok");
    assert.equal(manual.posted, true);
    assert.equal(manual.suggestions?.length, 1);
    const msgs = env.db.listMessages("hall");
    assert.equal(msgs.length, 1);
    assert.ok(msgs[0].content.includes("本次手动巡检完成"));
    assert.ok(!msgs[0].content.includes("bot-suggestions"));
    assert.ok(!msgs[0].content.includes("manualChunks"));

    // Mark started & delete events
    const started = env.bots.markSuggestionStarted(manual.suggestions![0].id, "orch-99");
    assert.equal(started?.status, "started");
    assert.equal(started?.orchestrationId, "orch-99");
    assert.equal(env.bots.deleteSuggestion(manual.suggestions![0].id), true);
    assert.ok(env.capturedEvents.some((e) => e.type === "bot.suggestion.delete"));

    // 4. tidyBotMemory compacts MEMORY.md safely while preserving [群主] owner rule
    mode = "tidy";
    const tidyRes = await env.bots.tidyBotMemory(bot.id);
    assert.equal(tidyRes.ok, true);
    assert.equal(tidyRes.beforeCount, 5);
    assert.equal(tidyRes.afterCount, 4);
    assert.equal(tidyRes.appliedOps, 1);
    const updatedBot = env.bots.getBot(bot.id)!;
    assert.ok(updatedBot.memory.includes("[群主] 绝不自动提交 git commit"));
    assert.ok(updatedBot.memory.includes("合并后的高频巡检经验"));

    // 5. Powered-OFF agent cleanly skips tidyBotMemory without invoking adapter
    const promptsBeforeOff = seenPrompts.length;
    env.gate.setPower("doubao", "off");
    const offTidy = await env.bots.tidyBotMemory(bot.id);
    assert.equal(offTidy.ok, false);
    assert.ok(offTidy.skippedReason?.includes("未通电"));
    assert.equal(seenPrompts.length, promptsBeforeOff);
  } finally {
    env.cleanup();
  }
});
