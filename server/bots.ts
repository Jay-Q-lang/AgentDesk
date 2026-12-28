import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { listRecentWorkFiles } from "./artifacts.ts";
import {
  applyMemoryTidyOps,
  BotSuggestionStore,
  buildMemoryTidyPrompt,
  numberAndHashMemory,
  parseBotSuggestions,
  parseMemoryTidyOps,
  stripBotSuggestionsBlock,
  type BotSuggestionFilter,
} from "./botSuggestions.ts";
import type { ChatEngine } from "./chatEngine.ts";
import type { HubDb } from "./db.ts";
import { sendDesktopNotification } from "./desktopNotify.ts";
import type { EventBus } from "./events.ts";
import type { PowerGate } from "./powerGate.ts";
import type { ProjectMemoryStore } from "./projectMemory.ts";
import type {
  AgentCapability,
  BotSuggestion,
  BotTriggerEvent,
  DomesticAgentId,
  HubEvent,
  MemoryTidyResult,
  StandingBot,
  StandingBotDetail,
} from "./types.ts";
import { inspectGitRepo } from "./worktree.ts";

const DOMESTIC_IDS: ReadonlySet<string> = new Set(["doubao", "workbuddy", "trae"]);
const BOT_MEMORY_RE = /```bot-memory\s*([\s\S]*?)```/i;
const MAX_MEMORY_BYTES = 32 * 1024;
const AUTO_TIDY_THRESHOLD = 24;
const TICK_INTERVAL_MS = 60_000;

export interface BotTemplate {
  key: string;
  name: string;
  emoji: string;
  description: string;
  capability: AgentCapability;
  scheduleMinutes: number;
  triggerEvents?: BotTriggerEvent[];
  soul: string;
}

export const BOT_TEMPLATES: BotTemplate[] = [
  {
    key: "code-inspector",
    name: "代码巡检官",
    emoji: "🔍",
    description: "定期检查项目目录里的改动、潜在 Bug、未清理的调试代码与 TODO，发现问题才汇报。",
    capability: "chat_only",
    scheduleMinutes: 60,
    triggerEvents: ["orchestration_concluded"],
    soul: [
      "# 角色设定：代码巡检官",
      "",
      "## 职责",
      "- 关注当前绑定项目目录的最近文件改动与 Git 状态。",
      "- 排查明显逻辑错误、安全隐患、硬编码密钥、未处理异常或残留调试语句。",
      "- 如果没有新改动或一切健康，定时巡检时直接回复 `NO_ACTION` 保持安静，绝不刷屏。",
      "",
      "## 汇报风格",
      "- 用简洁中文列点，每条注明文件路径和具体建议，控制在 180 字以内。",
      "- 如学到新的项目约定或长期风险，可在末尾用 ```bot-memory ... ``` 记 1 条备忘。",
    ].join("\n"),
  },
  {
    key: "daily-pm",
    name: "项目进度管家",
    emoji: "📋",
    description: "梳理当前话题的任务账本与最近产出，帮你盯住停滞项并给出下一步优先清单。",
    capability: "chat_only",
    scheduleMinutes: 180,
    soul: [
      "# 角色设定：项目进度管家",
      "",
      "## 职责",
      "- 结合项目目录最新改动与长期记忆，帮群主看清项目推进到了哪一步、有没有卡壳项。",
      "- 每次汇报直接给出「现状一句 + 建议立刻做的 1~2 件事」。",
      "- 如果距上次汇报没有任何变化，定时巡检直接输出 `NO_ACTION`。",
    ].join("\n"),
  },
  {
    key: "git-reviewer",
    name: "Git 审查助手",
    emoji: "🌿",
    description: "紧盯项目仓库主干与并行沙箱分支，提醒未合并的改动与合并风险。",
    capability: "chat_only",
    scheduleMinutes: 60,
    triggerEvents: ["worktree_ready"],
    soul: [
      "# 角色设定：Git 审查助手",
      "",
      "## 职责",
      "- 检查当前项目仓库是否干净、有没有长时间未合并的沙箱分支。",
      "- 发现脏工作区或待审查沙箱时，提醒群主去右侧「审查」页查看红绿 Diff 并决定合并或返工。",
      "- 主干干净且无待审查沙箱时，定时巡检回复 `NO_ACTION`。",
    ].join("\n"),
  },
];

export interface CreateBotInput {
  name: string;
  emoji?: string;
  description?: string;
  agentId?: DomesticAgentId;
  capability?: AgentCapability;
  conversationId?: string;
  workDir: string;
  scheduleMinutes?: number;
  triggerEvents?: BotTriggerEvent[];
  enabled?: boolean;
  soul?: string;
  memory?: string;
}

export interface UpdateBotInput {
  name?: string;
  emoji?: string;
  description?: string;
  agentId?: DomesticAgentId;
  capability?: AgentCapability;
  conversationId?: string;
  workDir?: string;
  scheduleMinutes?: number;
  triggerEvents?: BotTriggerEvent[];
  enabled?: boolean;
  soul?: string;
  memory?: string;
}

export interface BotRunResult {
  bot: StandingBotDetail;
  posted: boolean;
  status: "ok" | "error" | "skipped";
  summary: string;
  messageId?: string;
  suggestions?: BotSuggestion[];
}

export interface BotManagerDeps {
  botsRoot: string;
  db: HubDb;
  powerGate: PowerGate;
  events: EventBus;
  chatEngine: ChatEngine;
  projectMemory?: ProjectMemoryStore;
}

function nowIso(): string {
  return new Date().toISOString();
}

function sanitizeId(id: string): string {
  const clean = id.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!clean) throw new Error("无效的 Bot ID");
  return clean;
}

function assertDomesticAgent(agentId: string): DomesticAgentId {
  if (!DOMESTIC_IDS.has(agentId)) {
    throw new Error("常驻 Bot 仅允许绑定国内干将（豆包 / WorkBuddy / TRAE），绝不后台自动唤醒国外 AI");
  }
  return agentId as DomesticAgentId;
}

export class BotManager {
  readonly suggestions: BotSuggestionStore;
  private readonly botsRoot: string;
  private readonly db: HubDb;
  private readonly powerGate: PowerGate;
  private readonly events: EventBus;
  private readonly chatEngine: ChatEngine;
  private readonly projectMemory?: ProjectMemoryStore;
  private readonly runningIds = new Set<string>();
  private readonly tidyingIds = new Set<string>();
  private readonly lastEventTriggerAt = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;

  constructor(deps: BotManagerDeps) {
    this.botsRoot = deps.botsRoot;
    this.db = deps.db;
    this.powerGate = deps.powerGate;
    this.events = deps.events;
    this.chatEngine = deps.chatEngine;
    this.projectMemory = deps.projectMemory;
    fs.mkdirSync(this.botsRoot, { recursive: true });
    this.suggestions = new BotSuggestionStore(this.botsRoot);
  }

  private botDir(id: string): string {
    return path.join(this.botsRoot, sanitizeId(id));
  }

  private metaPath(id: string): string {
    return path.join(this.botDir(id), "bot.json");
  }

  private soulPath(id: string): string {
    return path.join(this.botDir(id), "SOUL.md");
  }

  private memoryPath(id: string): string {
    return path.join(this.botDir(id), "MEMORY.md");
  }

  private readMeta(id: string): StandingBot | null {
    const p = this.metaPath(id);
    if (!fs.existsSync(p)) return null;
    try {
      return JSON.parse(fs.readFileSync(p, "utf8")) as StandingBot;
    } catch {
      return null;
    }
  }

  private writeMeta(bot: StandingBot): void {
    const dir = this.botDir(bot.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.metaPath(bot.id), JSON.stringify(bot, null, 2), "utf8");
  }

  listBots(): StandingBotDetail[] {
    if (!fs.existsSync(this.botsRoot)) return [];
    const entries = fs.readdirSync(this.botsRoot, { withFileTypes: true });
    const out: StandingBotDetail[] = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const detail = this.getBot(ent.name);
      if (detail) out.push(detail);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getBot(id: string): StandingBotDetail | null {
    let cleanId: string;
    try {
      cleanId = sanitizeId(id);
    } catch {
      return null;
    }
    const meta = this.readMeta(cleanId);
    if (!meta) return null;
    const soul = fs.existsSync(this.soulPath(cleanId)) ? fs.readFileSync(this.soulPath(cleanId), "utf8") : "";
    const memory = fs.existsSync(this.memoryPath(cleanId)) ? fs.readFileSync(this.memoryPath(cleanId), "utf8") : "";
    return { ...meta, soul, memory };
  }

  createBot(input: CreateBotInput): StandingBotDetail {
    const id = `bot-${crypto.randomBytes(5).toString("hex")}`;
    const ts = nowIso();
    const agentId = assertDomesticAgent(input.agentId ?? "doubao");
    const name = input.name.trim() || "常驻助手";
    const scheduleMinutes =
      typeof input.scheduleMinutes === "number" && Number.isFinite(input.scheduleMinutes) && input.scheduleMinutes > 0
        ? Math.max(5, Math.min(1440, Math.round(input.scheduleMinutes)))
        : 0;

    const bot: StandingBot = {
      id,
      name,
      emoji: input.emoji?.trim() || "🤖",
      description: input.description?.trim() || "按 SOUL.md 设定与 MEMORY.md 长期记忆自主巡检干活",
      agentId,
      capability: input.capability === "work_chat" ? "work_chat" : "chat_only",
      conversationId: input.conversationId?.trim() || "hall",
      workDir: input.workDir.trim(),
      scheduleMinutes,
      triggerEvents: Array.isArray(input.triggerEvents) ? input.triggerEvents : [],
      enabled: input.enabled !== false,
      lastRunAt: null,
      lastRunStatus: null,
      lastRunSummary: null,
      createdAt: ts,
      updatedAt: ts,
    };

    const dir = this.botDir(id);
    fs.mkdirSync(dir, { recursive: true });
    this.writeMeta(bot);
    const defaultSoul =
      input.soul?.trim() ||
      `# 角色设定：${name}\n\n## 职责\n- 持续关注绑定项目目录的进展，按群主目标主动巡检并汇报关键发现。\n- 定时巡检如无重要变化，直接输出 \`NO_ACTION\` 保持安静。`;
    const defaultMemory =
      input.memory?.trim() || `# ${name} · 长期记忆 (MEMORY.md)\n\n- 创建时间：${ts}\n`;
    fs.writeFileSync(this.soulPath(id), defaultSoul, "utf8");
    fs.writeFileSync(this.memoryPath(id), defaultMemory, "utf8");

    return this.getBot(id)!;
  }

  updateBot(id: string, patch: UpdateBotInput): StandingBotDetail | null {
    const cur = this.getBot(id);
    if (!cur) return null;
    const nextAgentId = patch.agentId !== undefined ? assertDomesticAgent(patch.agentId) : cur.agentId;
    const nextSched =
      patch.scheduleMinutes !== undefined
        ? Number.isFinite(patch.scheduleMinutes) && patch.scheduleMinutes > 0
          ? Math.max(5, Math.min(1440, Math.round(patch.scheduleMinutes)))
          : 0
        : cur.scheduleMinutes;

    const updated: StandingBot = {
      id: cur.id,
      name: patch.name !== undefined ? patch.name.trim() || cur.name : cur.name,
      emoji: patch.emoji !== undefined ? patch.emoji.trim() || cur.emoji : cur.emoji,
      description: patch.description !== undefined ? patch.description.trim() : cur.description,
      agentId: nextAgentId,
      capability: patch.capability !== undefined ? (patch.capability === "work_chat" ? "work_chat" : "chat_only") : cur.capability,
      conversationId: patch.conversationId !== undefined ? patch.conversationId.trim() || cur.conversationId : cur.conversationId,
      workDir: patch.workDir !== undefined ? patch.workDir.trim() || cur.workDir : cur.workDir,
      scheduleMinutes: nextSched,
      triggerEvents: patch.triggerEvents !== undefined ? patch.triggerEvents : cur.triggerEvents ?? [],
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
      lastRunAt: cur.lastRunAt,
      lastRunStatus: cur.lastRunStatus,
      lastRunSummary: cur.lastRunSummary,
      createdAt: cur.createdAt,
      updatedAt: nowIso(),
    };
    this.writeMeta(updated);
    if (patch.soul !== undefined) {
      fs.writeFileSync(this.soulPath(cur.id), patch.soul, "utf8");
    }
    if (patch.memory !== undefined) {
      fs.writeFileSync(this.memoryPath(cur.id), patch.memory, "utf8");
    }
    return this.getBot(cur.id);
  }

  deleteBot(id: string): boolean {
    const cur = this.getBot(id);
    if (!cur) return false;
    fs.rmSync(this.botDir(cur.id), { recursive: true, force: true });
    return true;
  }

  appendMemory(id: string, note: string): void {
    const clean = note.trim();
    if (!clean) return;
    const memFile = this.memoryPath(id);
    const existing = fs.existsSync(memFile) ? fs.readFileSync(memFile, "utf8") : "";
    const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
    const addition = `\n- [${stamp}] ${clean.replace(/\r?\n/g, " / ")}\n`;
    let next = existing + addition;
    if (Buffer.byteLength(next, "utf8") > MAX_MEMORY_BYTES) {
      next = next.slice(-MAX_MEMORY_BYTES);
    }
    fs.writeFileSync(memFile, next, "utf8");

    if (process.env.HUB_DISABLE_PREWARM !== "1" && !this.tidyingIds.has(id)) {
      const eligibleCount = numberAndHashMemory(next).entries.filter((e) => !e.protected).length;
      if (eligibleCount >= AUTO_TIDY_THRESHOLD) {
        const meta = this.readMeta(id);
        if (meta && DOMESTIC_IDS.has(meta.agentId)) {
          const agent = this.powerGate.getAgent(meta.agentId);
          if (!agent.locked && agent.power === "on") {
            void this.tidyBotMemory(id).catch(() => {});
          }
        }
      }
    }
  }

  listSuggestions(filter?: BotSuggestionFilter): BotSuggestion[] {
    return this.suggestions.list(filter);
  }

  dismissSuggestion(id: string, reason?: string): BotSuggestion | null {
    const updated = this.suggestions.updateStatus(id, "dismissed", { dismissReason: reason });
    if (updated) {
      this.events.publish({ type: "bot.suggestion.upsert", suggestion: updated });
    }
    return updated;
  }

  markSuggestionStarted(id: string, orchestrationId?: string): BotSuggestion | null {
    const updated = this.suggestions.updateStatus(id, "started", { orchestrationId });
    if (updated) {
      this.events.publish({ type: "bot.suggestion.upsert", suggestion: updated });
    }
    return updated;
  }

  deleteSuggestion(id: string): boolean {
    const removed = this.suggestions.remove(id);
    if (removed) {
      this.events.publish({ type: "bot.suggestion.delete", id });
    }
    return removed;
  }

  async tidyBotMemory(id: string): Promise<MemoryTidyResult> {
    const bot = this.getBot(id);
    if (!bot) {
      return {
        ok: false,
        skippedReason: "Bot 不存在",
        beforeCount: 0,
        afterCount: 0,
        appliedOps: 0,
        protectedCount: 0,
        memory: "",
      };
    }

    assertDomesticAgent(bot.agentId);
    const { prompt, eligibleCount, protectedCount } = buildMemoryTidyPrompt(bot.memory);

    const agent = this.powerGate.getAgent(bot.agentId);
    if (agent.locked || agent.power !== "on") {
      return {
        ok: false,
        skippedReason: `${agent.name} 当前未通电，已跳过记忆整理（不会自动开启电源）`,
        beforeCount: eligibleCount,
        afterCount: eligibleCount,
        appliedOps: 0,
        protectedCount,
        memory: bot.memory,
      };
    }

    if (eligibleCount < 4) {
      return {
        ok: false,
        skippedReason: "记忆条目较少（<4 条可整理项），无需压缩",
        beforeCount: eligibleCount,
        afterCount: eligibleCount,
        appliedOps: 0,
        protectedCount,
        memory: bot.memory,
      };
    }

    if (this.tidyingIds.has(bot.id)) {
      return {
        ok: false,
        skippedReason: "该 Bot 正在整理记忆中，已跳过重复执行",
        beforeCount: eligibleCount,
        afterCount: eligibleCount,
        appliedOps: 0,
        protectedCount,
        memory: bot.memory,
      };
    }

    const conv = this.db.getConversation(bot.conversationId) ?? this.db.getConversation("hall");
    const convId = conv?.id ?? bot.conversationId;

    this.tidyingIds.add(bot.id);
    try {
      const silent = await this.chatEngine.runSilentPrompt({
        conversationId: convId,
        agentId: bot.agentId,
        prompt,
      });
      if (silent.status !== "done") {
        return {
          ok: false,
          skippedReason: silent.content.trim() || "记忆整理调用失败",
          beforeCount: eligibleCount,
          afterCount: eligibleCount,
          appliedOps: 0,
          protectedCount,
          memory: bot.memory,
        };
      }

      const ops = parseMemoryTidyOps(silent.content);
      const res = applyMemoryTidyOps(bot.memory, ops);
      if (res.ok && res.appliedOps > 0) {
        const memFile = this.memoryPath(bot.id);
        const latestDisk = fs.existsSync(memFile) ? fs.readFileSync(memFile, "utf8") : bot.memory;
        if (latestDisk !== bot.memory && !latestDisk.startsWith(bot.memory)) {
          return {
            ok: false,
            skippedReason: "整理期间 MEMORY.md 被手动修改，已放弃覆盖以保护你的最新改动",
            beforeCount: res.beforeCount,
            afterCount: res.beforeCount,
            appliedOps: 0,
            protectedCount: res.protectedCount,
            memory: latestDisk,
          };
        }
        const appendedTail = latestDisk.startsWith(bot.memory) ? latestDisk.slice(bot.memory.length) : "";
        const finalMemory = res.memory + appendedTail;
        fs.writeFileSync(memFile, finalMemory, "utf8");
        return { ...res, memory: finalMemory };
      }
      return res;
    } finally {
      this.tidyingIds.delete(bot.id);
    }
  }

  async runBot(
    id: string,
    reason: "manual" | "schedule" | "event" = "manual",
    eventContext?: string
  ): Promise<BotRunResult> {
    const bot = this.getBot(id);
    if (!bot) throw new Error("Bot 不存在");
    if (this.runningIds.has(bot.id)) {
      return { bot, posted: false, status: "skipped", summary: "该 Bot 正在执行中，已跳过重复触发" };
    }

    // Strict anti-ban & power-gate respect: NEVER auto-power-on an OFF agent or foreign AI!
    const agent = this.powerGate.getAgent(bot.agentId);
    if (agent.locked || agent.power !== "on") {
      const summary = `${agent.name} 当前未通电，Bot 已跳过（不会自动开启电源）`;
      this.saveRunMeta(bot.id, "skipped", summary);
      return { bot: this.getBot(bot.id)!, posted: false, status: "skipped", summary };
    }

    const conv = this.db.getConversation(bot.conversationId) ?? this.db.getConversation("hall");
    if (!conv) throw new Error("目标话题不存在");

    this.runningIds.add(bot.id);
    try {
      const workDir = bot.workDir && fs.existsSync(bot.workDir) ? bot.workDir : conv.workDir;
      const recentFiles = listRecentWorkFiles(workDir, 12);
      const gitInfo = await inspectGitRepo(workDir).catch(() => null);
      const activeWts = this.db.listWorktrees(conv.id).filter((w) => w.status === "active");
      const sharedMem = this.projectMemory?.read(workDir)?.trim() || "";
      const suggestionHistory = this.suggestions.buildHistoryPromptBlock(bot.id, workDir);

      const envBrief = [
        `【常驻 Bot 身份】${bot.emoji} ${bot.name}（触发方式：${reason === "manual" ? "用户手动立即执行" : reason === "event" ? "事件自动触发" : "定时自动巡检"}）`,
        eventContext ? `【触发事件上下文】${eventContext}` : "",
        `【绑定项目目录】${workDir}`,
        gitInfo?.isGitRepo
          ? `【Git 仓库状态】分支=${gitInfo.branch ?? "未知"}，工作区=${gitInfo.dirty ? "有未提交改动" : "干净"}，待审查沙箱=${activeWts.length}个`
          : `【Git 仓库状态】未初始化 Git 仓库`,
        recentFiles.length > 0
          ? `【最近改动文件】${recentFiles.slice(0, 8).map((f) => f.name).join(", ")}`
          : "【最近改动文件】暂无",
        "",
        "=== SOUL.md（你的职责与人设）===",
        bot.soul.slice(0, 4000),
        "",
        "=== MEMORY.md（你的长期记忆）===",
        bot.memory.slice(-3000),
        sharedMem ? `\n=== 项目共享记忆（所有 Bot 与主理人共用）===\n${sharedMem.slice(-2500)}` : "",
        suggestionHistory ? `\n${suggestionHistory}` : "",
        "",
        "【建议箱结构化投递（推荐）】如果你发现了值得群主一键交办的可执行工作项（修 Bug、清理 TODO、补测试、代码审查、安全修复等），请把它们放进 ```bot-suggestions\\n[{\"title\":\"简短标题\",\"why\":\"发现原因与影响\",\"ask\":\"给主理人的具体执行指令\",\"link\":\"可选文件路径\"}]\\n``` 代码块中（每次最多 3 条）。它们会自动进入右侧「建议箱」生成一键卡片，不会刷屏聊天窗；定时巡检时若只需投递建议卡片，正文可留空或写 `NO_ACTION`。",
        reason !== "manual"
          ? "【巡检铁律】如果经过检查发现没有值得打扰群主的新变化，且没有新建议，请只输出 `NO_ACTION` 两个词（绝不刷屏）。如果有值得汇报的进展/风险/建议，请用清晰简洁的中文汇报，并在末尾可选附带 ```bot-memory\\n一行新的长期备忘\\n```（会自动同步到你的 MEMORY.md 与项目共享记忆）。"
          : "【执行要求】这是群主主动点「立即执行」触发的巡检/任务，请按 SOUL.md 认真检查并给出清晰、有干货的中文结果；如需沉淀长期记忆，可在末尾附带 ```bot-memory\\n一行新的长期备忘\\n```（会自动同步到你的 MEMORY.md 与项目共享记忆）。",
      ]
        .filter((s) => s !== undefined)
        .join("\n");

      const prompt = this.chatEngine.buildContextPrompt(conv, bot.agentId, bot.capability, {
        extraInstruction: envBrief,
      });

      // Scheduled or event-triggered chat_only checks run silently first so NO_ACTION never flashes a bubble!
      if (reason !== "manual" && bot.capability === "chat_only") {
        const silent = await this.chatEngine.runSilentPrompt({
          conversationId: conv.id,
          agentId: bot.agentId,
          prompt,
        });
        const raw = silent.content.trim();
        if (silent.status !== "done") {
          const errSum = raw || "Bot 自动巡检失败";
          this.saveRunMeta(bot.id, "error", errSum);
          return { bot: this.getBot(bot.id)!, posted: false, status: "error", summary: errSum };
        }
        const m = BOT_MEMORY_RE.exec(raw);
        if (m?.[1]?.trim()) {
          this.appendMemory(bot.id, m[1].trim());
          this.projectMemory?.append(workDir, `${bot.emoji}${bot.name}`, m[1].trim());
        }
        const rawWithoutMemory = raw.replace(BOT_MEMORY_RE, "");
        const parsedSug = parseBotSuggestions(rawWithoutMemory);
        const addedSuggestions =
          parsedSug.suggestions.length > 0
            ? this.suggestions.addSuggestions(bot, parsedSug.suggestions)
            : [];
        for (const suggestion of addedSuggestions) {
          this.events.publish({ type: "bot.suggestion.upsert", suggestion });
        }

        const cleaned = parsedSug.stripped.trim();
        if (!cleaned || /^NO_ACTION\b/i.test(cleaned)) {
          if (addedSuggestions.length > 0) {
            const titles = addedSuggestions.map((s) => s.title).join("；");
            const summary = `新增 ${addedSuggestions.length} 条建议：${titles}`.slice(0, 140);
            this.saveRunMeta(bot.id, "ok", summary);
            const notifyBody = `新增 ${addedSuggestions.length} 条建议，点右侧「建议箱」一键处理`;
            this.events.publish({
              type: "notify",
              title: `${bot.emoji} ${bot.name}`,
              body: notifyBody,
              conversationId: conv.id,
              kind: "heartbeat",
            });
            if (this.powerGate.getConfig().desktopNotifications) {
              sendDesktopNotification(`${bot.emoji} ${bot.name}`, notifyBody);
            }
            return {
              bot: this.getBot(bot.id)!,
              posted: false,
              status: "ok",
              summary,
              suggestions: addedSuggestions,
            };
          }
          const summary = "定时巡检正常，无需打扰";
          this.saveRunMeta(bot.id, "ok", summary);
          return { bot: this.getBot(bot.id)!, posted: false, status: "ok", summary };
        }
        const bubble = this.db.insertMessage({
          conversationId: conv.id,
          role: "assistant",
          agentId: bot.agentId,
          model: silent.model,
          effort: silent.effort,
          capability: "chat_only",
          status: "done",
          content: `**${bot.emoji} [${bot.name}]**\n\n${cleaned}`,
          isProactive: true,
          durationMs: silent.durationMs,
        });
        this.events.publish({ type: "message.upsert", message: bubble });
        const summary = cleaned.replace(/\s+/g, " ").slice(0, 140);
        this.saveRunMeta(bot.id, "ok", summary);
        if (this.powerGate.getConfig().desktopNotifications) {
          sendDesktopNotification(`${bot.emoji} ${bot.name}`, summary.slice(0, 90));
        }
        return {
          bot: this.getBot(bot.id)!,
          posted: true,
          status: "ok",
          summary,
          messageId: bubble.id,
          ...(addedSuggestions.length > 0 ? { suggestions: addedSuggestions } : {}),
        };
      }

      let rawText = "";
      let extractedMemory = "";
      const msg = await this.chatEngine.executeAgentTurn({
        conversationId: conv.id,
        agentId: bot.agentId,
        prompt,
        capabilityOverride: bot.capability,
        workDirOverride: workDir !== conv.workDir ? workDir : undefined,
        isProactive: true,
        displayTransform: (raw) => {
          rawText = raw;
          const m = BOT_MEMORY_RE.exec(raw);
          if (m) extractedMemory = m[1].trim();
          const withoutMem = raw.replace(BOT_MEMORY_RE, "");
          const cleaned = stripBotSuggestionsBlock(withoutMem, true).trim();
          if (!cleaned) return "";
          return `**${bot.emoji} [${bot.name}]**\n\n${cleaned}`;
        },
      });

      const rawWithoutMem = (rawText || msg.content).replace(BOT_MEMORY_RE, "");
      const parsedSug = parseBotSuggestions(rawWithoutMem);
      const trimmedRaw = parsedSug.stripped.trim();
      if (msg.status === "error") {
        const errSum = msg.errorText || "Bot 执行失败";
        this.saveRunMeta(bot.id, "error", errSum);
        return { bot: this.getBot(bot.id)!, posted: true, status: "error", summary: errSum, messageId: msg.id };
      }

      const addedSuggestions =
        parsedSug.suggestions.length > 0
          ? this.suggestions.addSuggestions(bot, parsedSug.suggestions)
          : [];
      for (const suggestion of addedSuggestions) {
        this.events.publish({ type: "bot.suggestion.upsert", suggestion });
      }

      if (extractedMemory) {
        this.appendMemory(bot.id, extractedMemory);
        this.projectMemory?.append(workDir, `${bot.emoji}${bot.name}`, extractedMemory);
      }

      const summary =
        trimmedRaw.replace(/\s+/g, " ").slice(0, 140) ||
        (addedSuggestions.length > 0
          ? `新增 ${addedSuggestions.length} 条建议：${addedSuggestions.map((s) => s.title).join("；")}`.slice(0, 140)
          : "执行完成");
      this.saveRunMeta(bot.id, "ok", summary);

      if (this.powerGate.getConfig().desktopNotifications) {
        sendDesktopNotification(`${bot.emoji} ${bot.name}`, summary.slice(0, 90));
      }

      return {
        bot: this.getBot(bot.id)!,
        posted: true,
        status: "ok",
        summary,
        messageId: msg.id,
        ...(addedSuggestions.length > 0 ? { suggestions: addedSuggestions } : {}),
      };
    } finally {
      this.runningIds.delete(bot.id);
    }
  }

  private saveRunMeta(id: string, status: "ok" | "error" | "skipped", summary: string): void {
    const meta = this.readMeta(id);
    if (!meta) return;
    meta.lastRunAt = nowIso();
    meta.lastRunStatus = status;
    meta.lastRunSummary = summary;
    meta.updatedAt = meta.lastRunAt;
    this.writeMeta(meta);
  }

  startScheduler(): void {
    if (this.timer || process.env.HUB_DISABLE_PREWARM === "1") return;
    this.timer = setInterval(() => {
      void this.tickDueBots();
    }, TICK_INTERVAL_MS);
    this.timer.unref?.();
  }

  stopScheduler(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async handleHubEvent(ev: HubEvent): Promise<number> {
    let triggered = 0;
    let triggerKind: BotTriggerEvent | null = null;
    let convId: string | null = null;
    let context = "";

    if (ev.type === "worktree.upsert" && ev.worktree.status === "active") {
      triggerKind = "worktree_ready";
      convId = ev.worktree.conversationId;
      context = `干将 ${ev.worktree.agentId} 刚拉起/更新了沙箱分支 ${ev.worktree.branch}（任务：${ev.worktree.title}）`;
    } else if (ev.type === "orchestration.upsert" && ev.orchestration.phase === "concluded") {
      triggerKind = "orchestration_concluded";
      convId = ev.orchestration.conversationId;
      context = `主理人刚完成一轮分工协作（目标：${ev.orchestration.goal.slice(0, 80)}；结论：${ev.orchestration.verdict?.summary ?? "已收口"}）`;
    }

    if (!triggerKind || !convId) return 0;

    const now = Date.now();
    for (const bot of this.listBots()) {
      if (!bot.enabled) continue;
      if (!bot.triggerEvents?.includes(triggerKind)) continue;
      if (bot.conversationId !== convId) continue;
      const lastTrig = this.lastEventTriggerAt.get(bot.id) ?? 0;
      if (now - lastTrig < 30_000) continue;
      this.lastEventTriggerAt.set(bot.id, now);
      triggered += 1;
      await this.runBot(bot.id, "event", context).catch(() => {});
    }
    return triggered;
  }

  async tickDueBots(): Promise<void> {
    const now = Date.now();
    for (const bot of this.listBots()) {
      if (!bot.enabled || bot.scheduleMinutes <= 0) continue;
      if (this.runningIds.has(bot.id)) continue;
      const lastMs = bot.lastRunAt ? Date.parse(bot.lastRunAt) : 0;
      const intervalMs = bot.scheduleMinutes * 60_000;
      if (now - lastMs >= intervalMs) {
        await this.runBot(bot.id, "schedule").catch(() => {});
      }
    }
  }
}
