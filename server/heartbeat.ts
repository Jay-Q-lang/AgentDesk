// Muse-style proactive Heartbeat Engine (inspired by electricsheephq/heartbeat2 & OpenClaw HEARTBEAT).
// Only wakes domestic Captain on conversations where the user explicitly enabled `heartbeatEnabled`.
// Never touches locked or foreign AIs automatically — strict anti-ban compliance!

import { ChatEngine } from "./chatEngine.ts";
import { HubDb } from "./db.ts";
import { EventBus } from "./events.ts";
import { PowerGate } from "./powerGate.ts";
import type { AgentId } from "./types.ts";

const TICK_INTERVAL_MS = 60_000;
const IDLE_THRESHOLD_MS = 3 * 60_000;
// Only auto-follow-up conversations active within the last 60 minutes (never spam old archived topics!)
const MAX_STALE_MS = 60 * 60_000;

export class HeartbeatService {
  private readonly db: HubDb;
  private readonly powerGate: PowerGate;
  private readonly events: EventBus;
  private readonly chatEngine: ChatEngine;
  private timer: ReturnType<typeof setInterval> | null = null;
  private runningConvIds = new Set<string>();

  constructor(deps: { db: HubDb; powerGate: PowerGate; events: EventBus; chatEngine: ChatEngine }) {
    this.db = deps.db;
    this.powerGate = deps.powerGate;
    this.events = deps.events;
    this.chatEngine = deps.chatEngine;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, TICK_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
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

  private async tick(): Promise<void> {
    const captain = this.pickDomesticCaptain();
    if (!captain) return;
    const now = Date.now();
    for (const conv of this.db.listConversations()) {
      if (!conv.heartbeatEnabled) continue;
      if (this.runningConvIds.has(conv.id)) continue;
      const updatedMs = Date.parse(conv.updatedAt || "");
      const lastHbMs = conv.lastHeartbeatAt ? Date.parse(conv.lastHeartbeatAt) : 0;
      if (!Number.isFinite(updatedMs)) continue;
      // Only fire once per idle period, on recently active conversations (3 min ~ 60 min idle)
      const idleMs = now - updatedMs;
      if (idleMs < IDLE_THRESHOLD_MS || idleMs > MAX_STALE_MS) continue;
      if (lastHbMs >= updatedMs) continue;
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

    this.runningConvIds.add(conversationId);
    try {
      const prompt = this.chatEngine.buildContextPrompt(conv, captain, "chat_only", {
        extraInstruction: [
          `你现在是用户贴身的「主动幕僚（Muse 心跳巡检）」，用户刚离开聊天一会儿。`,
          `请快速扫一眼群聊记录和群公告白板，主动思考：`,
          `1. 有没有刚才聊到一半悬着没定、值得提醒用户拍板的事？`,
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

      const now = new Date().toISOString();
      const updatedConv = this.db.updateConversation(conversationId, { lastHeartbeatAt: now });
      if (updatedConv) this.events.publish({ type: "conversation.upsert", conversation: updatedConv });

      const clean = res.content.trim();
      if (res.status !== "done" || !clean || /^NO_NEED$/i.test(clean)) {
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
      this.events.publish({ type: "message.upsert", message: bubble });
      return { posted: true, message: clean };
    } finally {
      this.runningConvIds.delete(conversationId);
    }
  }
}
