// Muse-style proactive Heartbeat, Wake-Up Briefing & Task Ledger Companion Engine.
// Strictly domestic-only (doubao / workbuddy) for all background autonomous wakes — NEVER wakes or probes foreign AIs!

import { ChatEngine } from "./chatEngine.ts";
import { HALL_ID, HubDb } from "./db.ts";
import { sendDesktopNotification } from "./desktopNotify.ts";
import { EventBus } from "./events.ts";
import { PowerGate } from "./powerGate.ts";
import type { AgentId, BriefingReason, BriefingSnapshot, LedgerTask } from "./types.ts";

const TICK_INTERVAL_MS = 60_000;
const WAKE_GAP_THRESHOLD_MS = 5 * 60_000;
const BOOT_CATCHUP_GAP_MS = 20 * 60_000;
const IDLE_THRESHOLD_MS = 3 * 60_000;
// Only auto-follow-up conversations active within the last 60 minutes (never spam old archived topics!)
const MAX_STALE_MS = 60 * 60_000;
const META_LAST_TICK = "last_tick_at";
const META_BRIEFING = "briefing_snapshot";

export function computeStalledTasks(tasks: LedgerTask[], nowMs: number = Date.now()): LedgerTask[] {
  return tasks.filter((t) => {
    if (t.status === "done") return false;
    if (t.snoozedUntil) {
      const snoozeMs = Date.parse(t.snoozedUntil);
      if (Number.isFinite(snoozeMs) && snoozeMs > nowMs) return false;
    }
    if (t.status === "stuck") return true;
    const touchedMs = Date.parse(t.lastTouchedAt || t.updatedAt || t.createdAt);
    if (!Number.isFinite(touchedMs)) return false;
    const thresholdMs = Math.max(1, t.staleAfterHours || 18) * 3600_000;
    return nowMs - touchedMs >= thresholdMs;
  });
}

function isSnoozedNow(task: LedgerTask, nowMs: number): boolean {
  if (!task.snoozedUntil) return false;
  const ms = Date.parse(task.snoozedUntil);
  return Number.isFinite(ms) && ms > nowMs;
}

function formatStalledHours(task: LedgerTask, nowMs: number): string {
  const touchedMs = Date.parse(task.lastTouchedAt || task.updatedAt || task.createdAt);
  if (!Number.isFinite(touchedMs)) return "";
  const hours = Math.max(1, Math.round((nowMs - touchedMs) / 3600_000));
  if (hours >= 24) return `${Math.floor(hours / 24)} 天`;
  return `${hours} 小时`;
}

function buildDeterministicSummary(
  reason: BriefingReason,
  openTasks: LedgerTask[],
  stalledTasks: LedgerTask[],
  nowMs: number
): string {
  const prefix =
    reason === "wake"
      ? "欢迎回来！电脑唤醒后我帮你顺手核对了一遍任务账本："
      : reason === "boot"
        ? "开机自检完毕，这是今天的任务续接早报："
        : "最新任务巡检简报：";
  if (openTasks.length === 0) {
    return `${prefix}当前账本清空，没有挂起的待办。如果有点懵不知道今天先干啥，点下方「帮我理清今天重点」一起定 3 个小目标！`;
  }
  if (stalledTasks.length > 0) {
    const top = stalledTasks[0];
    const age = formatStalledHours(top, nowMs);
    const tail = stalledTasks.length > 1 ? `，另有 ${stalledTasks.length - 1} 项也已停滞` : "";
    return `${prefix}「${top.title}」已停滞${age ? ` ${age}` : ""}${tail}。点右侧「▶ 继续」就能把上下文原样接回群聊直接推进。`;
  }
  return `${prefix}目前共有 ${openTasks.length} 项待推进任务，节奏正常。优先项：「${openTasks[0].title}」，随时可点「▶ 继续」开干。`;
}

function parseExtractedTasksJson(raw: string): Array<{ title: string; assignee?: AgentId | "user"; nextAction?: string }> {
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = (fence ? fence[1] : raw).trim();
  const start = candidate.indexOf("[");
  const end = candidate.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  try {
    const arr = JSON.parse(candidate.slice(start, end + 1)) as unknown;
    if (!Array.isArray(arr)) return [];
    const validAssignees = new Set(["doubao", "workbuddy", "claude", "chatgpt", "gemini", "grok", "user"]);
    const out: Array<{ title: string; assignee?: AgentId | "user"; nextAction?: string }> = [];
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const title = typeof obj.title === "string" ? obj.title.trim().slice(0, 120) : "";
      if (!title) continue;
      const rawAssignee = typeof obj.assignee === "string" ? obj.assignee.trim().toLowerCase() : "";
      const assignee = validAssignees.has(rawAssignee) ? (rawAssignee as AgentId | "user") : undefined;
      const nextAction = typeof obj.nextAction === "string" ? obj.nextAction.trim().slice(0, 200) : undefined;
      out.push({ title, assignee, nextAction });
      if (out.length >= 4) break;
    }
    return out;
  } catch {
    return [];
  }
}

export class HeartbeatService {
  private readonly db: HubDb;
  private readonly powerGate: PowerGate;
  private readonly events: EventBus;
  private readonly chatEngine: ChatEngine;
  private readonly desktopNotifyFn: (title: string, body: string) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;
  private lastTickMs = Date.now();
  private runningConvIds = new Set<string>();

  constructor(deps: {
    db: HubDb;
    powerGate: PowerGate;
    events: EventBus;
    chatEngine: ChatEngine;
    desktopNotify?: (title: string, body: string) => void;
  }) {
    this.db = deps.db;
    this.powerGate = deps.powerGate;
    this.events = deps.events;
    this.chatEngine = deps.chatEngine;
    this.desktopNotifyFn = deps.desktopNotify ?? ((title, body) => sendDesktopNotification(title, body));
  }

  private fireNotification(
    title: string,
    body: string,
    kind: "heartbeat" | "briefing" | "stale",
    conversationId?: string
  ): void {
    this.events.publish({ type: "notify", title, body, kind, conversationId });
    if (this.powerGate.getConfig().desktopNotifications !== false) {
      this.desktopNotifyFn(title, body);
    }
  }

  start(): void {
    if (this.timer) return;
    const now = Date.now();
    this.lastTickMs = now;

    // Boot / restart catch-up: if Hub was down >= 20 min (or first run today) and open tasks exist, refresh briefing non-blockingly!
    const prevTickStr = this.db.getMeta(META_LAST_TICK);
    const prevTickMs = prevTickStr ? Date.parse(prevTickStr) : 0;
    const todayStr = new Date(now).toISOString().slice(0, 10);
    const prevDayStr = prevTickStr ? prevTickStr.slice(0, 10) : "";
    const shouldBootCatchup =
      !prevTickMs || now - prevTickMs >= BOOT_CATCHUP_GAP_MS || (prevDayStr && prevDayStr !== todayStr);
    this.db.setMeta(META_LAST_TICK, new Date(now).toISOString());

    if (shouldBootCatchup) {
      this.bootTimer = setTimeout(() => {
        const openTasks = this.db.listLedgerTasks("open");
        const stalled = computeStalledTasks(openTasks, Date.now());
        if (openTasks.length > 0) {
          void this.generateBriefing("boot", {
            notify: stalled.length > 0 || prevDayStr !== todayStr,
            useAiSummary: false,
          }).catch(() => {});
        }
      }, 2000);
      this.bootTimer.unref?.();
    }

    this.timer = setInterval(() => {
      void this.tick();
    }, TICK_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.bootTimer) {
      clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private pickDomesticCaptain(): AgentId | null {
    const cfg = this.powerGate.getConfig();
    const pref = cfg.orchestration.defaultFacilitator;
    const online = this.powerGate.onlineAgentIds();
    // Strictly domestic only for background autonomous wakes!
    if ((pref === "doubao" || pref === "workbuddy") && online.includes(pref)) return pref;
    if (online.includes("doubao")) return "doubao";
    if (online.includes("workbuddy")) return "workbuddy";
    return null;
  }

  private readPersistedBriefing(): BriefingSnapshot | null {
    const raw = this.db.getMeta(META_BRIEFING);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as BriefingSnapshot;
    } catch {
      return null;
    }
  }

  private saveBriefing(snap: BriefingSnapshot): void {
    this.db.setMeta(META_BRIEFING, JSON.stringify(snap));
    this.events.publish({ type: "briefing.updated", briefing: snap });
  }

  getBriefingPayload(nowMs: number = Date.now()): {
    briefing: BriefingSnapshot;
    openTasks: LedgerTask[];
    stalledTasks: LedgerTask[];
    snoozedCount: number;
  } {
    const allOpen = this.db.listLedgerTasks("open");
    const stalledTasks = computeStalledTasks(allOpen, nowMs);
    const snoozedCount = allOpen.filter((t) => isSnoozedNow(t, nowMs)).length;
    const activeOpen = allOpen.filter((t) => !isSnoozedNow(t, nowMs));
    const stored = this.readPersistedBriefing();
    const briefing: BriefingSnapshot = stored
      ? {
          ...stored,
          stalledCount: stalledTasks.length,
          openCount: activeOpen.length,
        }
      : {
          generatedAt: new Date(nowMs).toISOString(),
          reason: "daily",
          summary: buildDeterministicSummary("daily", activeOpen, stalledTasks, nowMs),
          stalledCount: stalledTasks.length,
          openCount: activeOpen.length,
          dismissedAt: null,
        };
    return { briefing, openTasks: activeOpen, stalledTasks, snoozedCount };
  }

  async generateBriefing(
    reason: BriefingReason,
    opts: { notify?: boolean; useAiSummary?: boolean } = {}
  ): Promise<BriefingSnapshot> {
    const nowMs = Date.now();
    const allOpen = this.db.listLedgerTasks("open");
    const stalledTasks = computeStalledTasks(allOpen, nowMs);
    const activeOpen = allOpen.filter((t) => !isSnoozedNow(t, nowMs));

    let summary = buildDeterministicSummary(reason, activeOpen, stalledTasks, nowMs);

    if (opts.useAiSummary && activeOpen.length > 0) {
      const captain = this.pickDomesticCaptain();
      if (captain) {
        try {
          const lines = activeOpen.slice(0, 6).map((t, i) => {
            const isStalled = stalledTasks.some((s) => s.id === t.id);
            return `${i + 1}. [${t.status}${isStalled ? "/停滞" : ""}] ${t.title}${t.blocker ? `（卡点：${t.blocker}）` : ""}${t.nextAction ? ` -> 下一步：${t.nextAction}` : ""}`;
          });
          const res = await this.chatEngine.runSilentPrompt({
            conversationId: HALL_ID,
            agentId: captain,
            prompt: [
              "你是用户的贴身幕僚，请根据下面这份待办任务账本，写 2 句话（不超过 90 字）的早报开场白：",
              "1. 点出最该先动或停滞最久的那 1 件事；",
              "2. 语气自然亲切、不啰嗦、不加标题或列表符号。",
              "",
              lines.join("\n"),
            ].join("\n"),
          });
          if (res.status === "done" && res.content.trim()) {
            summary = res.content.trim().slice(0, 260);
          }
        } catch {
          /* keep deterministic fallback */
        }
      }
    }

    const snap: BriefingSnapshot = {
      generatedAt: new Date(nowMs).toISOString(),
      reason,
      summary,
      stalledCount: stalledTasks.length,
      openCount: activeOpen.length,
      dismissedAt: null,
    };
    this.saveBriefing(snap);

    if (opts.notify && (stalledTasks.length > 0 || activeOpen.length > 0)) {
      const title =
        stalledTasks.length > 0
          ? `☀️ AI 协作室早报 · ${stalledTasks.length} 项任务已停滞`
          : `☀️ AI 协作室早报 · ${activeOpen.length} 项待办可继续`;
      this.fireNotification(title, summary, stalledTasks.length > 0 ? "stale" : "briefing", HALL_ID);
    }

    return snap;
  }

  dismissBriefing(): BriefingSnapshot {
    const payload = this.getBriefingPayload();
    const dismissed: BriefingSnapshot = {
      ...payload.briefing,
      dismissedAt: new Date().toISOString(),
    };
    this.saveBriefing(dismissed);
    return dismissed;
  }

  async extractTasksFromConversation(conversationId: string): Promise<{ created: LedgerTask[]; totalOpen: number }> {
    const conv = this.db.getConversation(conversationId);
    if (!conv) throw new Error("会话不存在");
    const captain = this.pickDomesticCaptain();
    if (!captain) {
      throw new Error("请先在右上角「⚡ 电源」启动豆包或 WorkBuddy，才能自动从聊天提炼待办");
    }

    const recent = this.db
      .listMessages(conversationId)
      .filter((m) => m.status === "done" || m.role === "user")
      .slice(-16);
    if (recent.length === 0) {
      return { created: [], totalOpen: this.db.listLedgerTasks("open").length };
    }

    const existingOpen = this.db.listLedgerTasks("open");
    const existingTitles = new Set(existingOpen.map((t) => t.title.trim().toLowerCase()));
    const transcript = recent
      .map((m) => `[${m.role === "user" ? "用户" : m.agentId || "AI"}]: ${m.content.slice(0, 600)}`)
      .join("\n\n");

    const prompt = [
      "你是「任务提炼助手」。请阅读下面的聊天记录，找出【尚未完成、后续还需要推进或确认】的 1~4 条具体任务/待办。",
      "规则：",
      "1. 只输出严格合法的 JSON 数组，不要输出任何额外文字。如果没有未完成任务，输出 []。",
      '2. 格式：[{"title":"简短明确的动词开头标题（<=24字）","assignee":"doubao|workbuddy|gemini|grok|user","nextAction":"5分钟能开始的下一步具体动作（<=40字）"}]',
      existingOpen.length > 0
        ? `3. 已有待办（请勿重复提炼）：${existingOpen.map((t) => t.title).join("、")}`
        : "3. 只提炼真正有价值、可执行的具体事项，不要提炼寒暄。",
      "",
      conv.board?.trim() ? `【群公告白板】\n${conv.board.trim().slice(0, 800)}\n` : "",
      "【最近聊天】",
      transcript,
    ]
      .filter(Boolean)
      .join("\n");

    const res = await this.chatEngine.runSilentPrompt({
      conversationId,
      agentId: captain,
      prompt,
    });
    if (res.status !== "done") {
      throw new Error(res.errorText || "自动提炼待办失败");
    }

    const parsed = parseExtractedTasksJson(res.content);
    const created: LedgerTask[] = [];
    for (const item of parsed) {
      const key = item.title.trim().toLowerCase();
      if (!key || existingTitles.has(key)) continue;
      existingTitles.add(key);
      const saved = this.db.insertLedgerTask({
        conversationId,
        title: item.title,
        assignee: item.assignee ?? null,
        nextAction: item.nextAction ?? null,
      });
      this.events.publish({ type: "ledger.upsert", item: saved });
      created.push(saved);
    }

    return { created, totalOpen: this.db.listLedgerTasks("open").length };
  }

  async clarifyTodayFocus(conversationId: string): Promise<{ posted: boolean; message: string }> {
    const conv = this.db.getConversation(conversationId);
    if (!conv) throw new Error("会话不存在");
    const captain = this.pickDomesticCaptain();
    if (!captain) {
      throw new Error("请先在右上角「⚡ 电源」启动豆包或 WorkBuddy，才能帮你理清今天重点");
    }

    const { openTasks, stalledTasks } = this.getBriefingPayload();
    const recentMsgs = this.db
      .listMessages(conversationId)
      .filter((m) => m.status === "done" || m.role === "user")
      .slice(-10);
    const hallMsgs =
      conversationId !== HALL_ID
        ? this.db
            .listMessages(HALL_ID)
            .filter((m) => m.status === "done" || m.role === "user")
            .slice(-6)
        : [];

    const ledgerBlock =
      openTasks.length > 0
        ? openTasks
            .slice(0, 8)
            .map((t, i) => {
              const stalled = stalledTasks.some((s) => s.id === t.id) ? "【已停滞】" : "";
              return `${i + 1}. ${stalled}${t.title}${t.blocker ? `（卡点：${t.blocker}）` : ""}${t.nextAction ? `｜下一步：${t.nextAction}` : ""}`;
            })
            .join("\n")
        : "（当前任务账本为空）";

    const chatBlock = [...hallMsgs, ...recentMsgs]
      .slice(-10)
      .map((m) => `[${m.role === "user" ? "用户" : m.agentId || "AI"}]: ${m.content.slice(0, 350)}`)
      .join("\n");

    const prompt = [
      "用户现在有点发懵、拿不准今天该从哪件事下手。你是他的贴身主理人兼军师，请结合任务账本与最近聊过的内容，帮他迅速破局！",
      "输出要求：",
      "1. 直接给出【今天最值得先做的 3 个具体选项】（编号 1、2、3），优先把「已停滞」或「5 分钟就能出正反馈」的事排前面；",
      "2. 如果账本和聊天都很空，就给 3 个最实用、马上能启动的协作切入点（例如：梳理手头一个卡住的问题 / 拆解一个新想法 / 复盘昨天做了一半的事）；",
      "3. 每个选项写清【做什么】+【第一步 5 分钟怎么起步】；",
      "4. 结尾轻松问一句：「回个 1、2 或 3，或者直接口述个模糊念头，我立刻拉大家开干！」总字数控制在 220 字以内。",
      "",
      "【任务账本】",
      ledgerBlock,
      "",
      chatBlock ? `【最近讨论上下文】\n${chatBlock}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const res = await this.chatEngine.runSilentPrompt({
      conversationId,
      agentId: captain,
      prompt,
    });
    const clean = res.content.trim();
    if (res.status !== "done" || !clean) {
      throw new Error(res.errorText || "生成今日重点建议失败");
    }

    const bubble = this.db.insertMessage({
      conversationId,
      role: "assistant",
      agentId: captain,
      model: res.model,
      effort: res.effort,
      capability: "chat_only",
      status: "done",
      content: clean,
      isProactive: true,
      durationMs: res.durationMs,
    });
    this.events.publish({ type: "message.upsert", message: bubble });
    return { posted: true, message: clean };
  }

  async resumeLedgerTask(
    taskId: string,
    preferredConversationId?: string
  ): Promise<{ item: LedgerTask; conversationId: string; targets: AgentId[]; done: Promise<unknown> }> {
    const task = this.db.getLedgerTask(taskId);
    if (!task) throw new Error("该任务不存在");
    const updated = this.db.updateLedgerTask(task.id, {
      status: "doing",
      snoozedUntil: null,
      lastTouchedAt: new Date().toISOString(),
    })!;
    this.events.publish({ type: "ledger.upsert", item: updated });

    const candidateConvId = task.conversationId || preferredConversationId || HALL_ID;
    const targetConvId = this.db.getConversation(candidateConvId) ? candidateConvId : HALL_ID;

    const online = this.powerGate.onlineAgentIds();
    const targetAgents =
      task.assignee && task.assignee !== "user" && online.includes(task.assignee) ? [task.assignee] : undefined;

    const lines = [
      `继续推进待办任务「${updated.title}」`,
      updated.blocker ? `此前卡点：${updated.blocker}` : "",
      updated.nextAction ? `建议下一步：${updated.nextAction}` : "",
      "请直接接着往下推进，或先给我一个马上可拍板的方案/动作。",
    ].filter(Boolean);

    const run = await this.chatEngine.sendUserMessage(targetConvId, {
      text: lines.join("\n"),
      targetAgents,
      sourceChannel: "web",
    });
    return { item: updated, conversationId: targetConvId, targets: run.targets, done: run.done };
  }

  private async tick(): Promise<void> {
    const now = Date.now();
    const gapMs = now - this.lastTickMs;
    this.lastTickMs = now;
    this.db.setMeta(META_LAST_TICK, new Date(now).toISOString());

    // Sleep / hibernate wake-up detection: if event loop jumped > 5 minutes, PC just woke up!
    if (gapMs >= WAKE_GAP_THRESHOLD_MS) {
      const openTasks = this.db.listLedgerTasks("open");
      if (openTasks.length > 0) {
        void this.generateBriefing("wake", { notify: true, useAiSummary: false }).catch(() => {});
      }
    }

    const captain = this.pickDomesticCaptain();
    if (!captain) return;

    for (const conv of this.db.listConversations()) {
      if (!conv.heartbeatEnabled) continue;
      if (this.runningConvIds.has(conv.id)) continue;
      // Never interrupt an active AI turn or active Captain orchestration!
      if (this.chatEngine.listBusyAgents(conv.id).length > 0) continue;
      const hasActiveOrch = this.db
        .listOrchestrations(conv.id)
        .some((o) => o.phase === "decomposing" || o.phase === "executing" || o.phase === "reviewing");
      if (hasActiveOrch) continue;
      const updatedMs = Date.parse(conv.updatedAt || "");
      const lastHbMs = conv.lastHeartbeatAt ? Date.parse(conv.lastHeartbeatAt) : 0;
      if (!Number.isFinite(updatedMs)) continue;
      // Only fire once per idle period, on recently active conversations (3 min ~ 60 min idle)
      const idleMs = now - updatedMs;
      if (idleMs < IDLE_THRESHOLD_MS || idleMs > MAX_STALE_MS) continue;
      if (lastHbMs >= updatedMs) continue;
      // Never talk to itself twice in a row when the user hasn't replied since the last proactive reminder
      const lastMsg = this.db.listMessages(conv.id).at(-1);
      if (lastMsg?.isProactive) continue;
      void this.runCheck(conv.id, captain).catch(() => {});
    }
  }

  async runCheck(conversationId: string, forcedCaptain?: AgentId): Promise<{ posted: boolean; message?: string }> {
    if (this.runningConvIds.has(conversationId)) {
      return { posted: false, message: "巡检正在进行中" };
    }
    const conv = this.db.getConversation(conversationId);
    if (!conv) throw new Error("会话不存在");
    const captain = forcedCaptain ?? this.pickDomesticCaptain();
    if (!captain) {
      throw new Error("请先在右上角「⚡ 电源」启动豆包或 WorkBuddy，才能运行主动巡检");
    }

    const msgs = this.db.listMessages(conversationId).filter((m) => m.status === "done" || m.role === "user");
    if (msgs.length === 0) {
      return { posted: false, message: "当前会话暂无内容可供巡检" };
    }

    const openTasks = this.db.listLedgerTasks("open").slice(0, 6);
    const ledgerHint =
      openTasks.length > 0
        ? `\n当前任务账本里已记录的待办：${openTasks.map((t) => `「${t.title}」(${t.status})`).join("、")}。`
        : "";

    this.runningConvIds.add(conversationId);
    try {
      const prompt = this.chatEngine.buildContextPrompt(conv, captain, "chat_only", {
        extraInstruction: [
          `你现在是用户贴身的「主动幕僚（Muse 心跳巡检）」，用户刚离开聊天一会儿。${ledgerHint}`,
          `请快速扫一眼群聊记录和群公告白板，主动思考：`,
          `1. 有没有刚才聊到一半悬着没定、值得提醒用户拍板或收尾的事？`,
          `2. 有没有一个明显的坑点、遗漏或下一步更省事的做法？`,
          `如果确实没有值得打扰的新想法，只回复两个字：NO_NEED。`,
          `如果有价值，直接像老搭档一样发 2~3 句简短提醒/建议（100~180 字，直奔重点，结尾问一句要不要我立刻推进）。`,
        ].join("\n"),
      });

      const res = await this.chatEngine.runSilentPrompt({
        conversationId,
        agentId: captain,
        prompt,
      });

      const clean = res.content.trim();
      if (res.status !== "done" || !clean || /^NO_NEED$/i.test(clean)) {
        const now = new Date().toISOString();
        const freshConv = this.db.getConversation(conversationId);
        const updatedConv = this.db.updateConversation(conversationId, {
          lastHeartbeatAt: now,
          updatedAt: freshConv?.updatedAt ?? conv.updatedAt,
        });
        if (updatedConv) this.events.publish({ type: "conversation.upsert", conversation: updatedConv });
        return { posted: false, message: "巡检完成：目前一切井然有序，无需打扰" };
      }

      const bubble = this.db.insertMessage({
        conversationId,
        role: "assistant",
        agentId: captain,
        model: res.model,
        effort: res.effort,
        capability: "chat_only",
        status: "done",
        content: clean,
        isProactive: true,
        durationMs: res.durationMs,
      });
      // Record lastHeartbeatAt AFTER inserting the bubble so lastHeartbeatAt >= updatedAt (prevents self-trigger loop!)
      const updatedConv = this.db.updateConversation(conversationId, {
        lastHeartbeatAt: bubble.createdAt,
        updatedAt: bubble.createdAt,
      });
      if (updatedConv) this.events.publish({ type: "conversation.upsert", conversation: updatedConv });
      this.events.publish({ type: "message.upsert", message: bubble });
      this.fireNotification(`✨ 主动巡检提醒 · ${conv.title}`, clean.slice(0, 140), "heartbeat", conversationId);
      return { posted: true, message: clean };
    } finally {
      this.runningConvIds.delete(conversationId);
    }
  }
}
