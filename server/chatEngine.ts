import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CliAdapter } from "./adapters/types.ts";
import { diffWorkDir, MAX_SCAN_ENTRIES, snapshotWorkDir } from "./artifacts.ts";
import { DOMESTIC_AGENTS } from "./config.ts";
import { ContextPackManager, parseUploadedAttachments } from "./contextPack.ts";
import { HubDb } from "./db.ts";
import { AGENTDESK_TOOLS_HINT } from "./deliverableTools.ts";
import { EventBus } from "./events.ts";
import { AgentPowerOffError, PowerGate } from "./powerGate.ts";
import type { ProjectMemoryStore } from "./projectMemory.ts";
import type {
  AgentCapability,
  AgentId,
  Conversation,
  Message,
  MessageVerifyGate,
  SourceChannel,
} from "./types.ts";
import { getGitStatusPorcelain, getWorktreeDiff, inspectGitRepo, runShellCommand } from "./worktree.ts";

const MENTION_ALIASES: Record<string, AgentId> = {
  豆包: "doubao",
  doubao: "doubao",
  workbuddy: "workbuddy",
  codebuddy: "workbuddy",
  claude: "claude",
  chatgpt: "chatgpt",
  gpt: "chatgpt",
  gemini: "gemini",
  grok: "grok",
};

const LEADING_MENTION_RE = /^\s*@([\u4e00-\u9fa5A-Za-z0-9_-]+)/;
const MAX_DOMESTIC_PROMPT_CHARS = 20_000;
const MAX_FOREIGN_PROMPT_CHARS = 36_000;
const MAX_PROJECT_MEMORY_PROMPT_CHARS = 2_500;
const MAX_GIT_DIFF_PROMPT_CHARS = 6_000;
const AUTO_VERIFY_TIMEOUT_MS = 90_000;
const AUTO_VERIFY_OUTPUT_CAP = 6_000;
const STEER_PARTIAL_CAP = 600;
const STEER_ABORT_WAIT_MS = 3_000;

export function parseLeadingMention(
  text: string,
  onlineAgentIds: readonly AgentId[]
): { agentId: AgentId; online: boolean } | null {
  const m = LEADING_MENTION_RE.exec(text);
  if (!m) return null;
  const raw = m[1];
  const mapped = MENTION_ALIASES[raw.toLowerCase()] ?? MENTION_ALIASES[raw];
  if (!mapped) return null;
  return { agentId: mapped, online: onlineAgentIds.includes(mapped) };
}

export function parseMentionsDetailed(
  text: string,
  onlineAgentIds: readonly AgentId[]
): { online: AgentId[]; offline: AgentId[] } {
  const onlineSet = new Set(onlineAgentIds);
  const pickedOnline: AgentId[] = [];
  const pickedOffline: AgentId[] = [];
  const regex = /@([\u4e00-\u9fa5A-Za-z0-9_-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    const token = m[1].toLowerCase();
    const mapped = MENTION_ALIASES[token] ?? MENTION_ALIASES[m[1]];
    if (!mapped) continue;
    if (onlineSet.has(mapped)) {
      if (!pickedOnline.includes(mapped)) pickedOnline.push(mapped);
    } else if (!pickedOffline.includes(mapped)) {
      pickedOffline.push(mapped);
    }
  }
  return { online: pickedOnline, offline: pickedOffline };
}

export function parseMentions(text: string, onlineAgentIds: readonly AgentId[]): AgentId[] {
  return parseMentionsDetailed(text, onlineAgentIds).online;
}

export interface ChatEngineDeps {
  db: HubDb;
  powerGate: PowerGate;
  events: EventBus;
  uploadsRoot: string;
  runsDir: string;
  adapterResolver: (id: AgentId) => CliAdapter | null;
  contextPacks?: ContextPackManager;
  projectMemory?: ProjectMemoryStore;
  hubRootDir?: string;
}

export interface SendMessageInput {
  text: string;
  targetAgentId?: AgentId;
  includeDiff?: boolean;
  quoteMessageId?: string | null;
  attachmentIds?: string[];
  skillPrompt?: string;
  sourceChannel?: SourceChannel;
  isInterject?: boolean;
}

export interface SteerConversationInput {
  text: string;
  attachmentIds?: string[];
  sourceChannel?: SourceChannel;
}

export interface ExecuteAgentTurnOptions {
  conversationId: string;
  agentId: AgentId;
  prompt: string | (() => string);
  workDirOverride?: string;
  capabilityOverride?: AgentCapability;
  modelOverride?: string;
  effortOverride?: string;
  quoteMessageId?: string | null;
  displayTransform?: (raw: string) => string;
  attachmentPaths?: string[];
  recordedTurnFiles?: Set<string>;
}

interface ActiveRun {
  messageId: string;
  agentId: AgentId;
  conversationId: string;
  controller: AbortController;
  isSilent: boolean;
  getPartialContent: () => string;
  donePromise?: Promise<unknown>;
}

const FOREIGN_BRAIN_SET: ReadonlySet<AgentId> = new Set(["chatgpt", "claude", "gemini", "grok"]);
const DEFAULT_HUB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function trimWithEllipsis(text: string, maxChars: number, label = "已截断"): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const suffix = `\n...(${label})`;
  if (maxChars <= suffix.length + 16) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - suffix.length)}${suffix}`;
}

export class ChatEngine {
  private readonly db: HubDb;
  private readonly powerGate: PowerGate;
  private readonly events: EventBus;
  private readonly uploadsRoot: string;
  private readonly runsDir: string;
  private readonly adapterResolver: (id: AgentId) => CliAdapter | null;
  private readonly contextPacks: ContextPackManager;
  private readonly projectMemory?: ProjectMemoryStore;
  private readonly hubRootDir: string;
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly convLocks = new Map<string, Promise<void>>();

  constructor(deps: ChatEngineDeps) {
    this.db = deps.db;
    this.powerGate = deps.powerGate;
    this.events = deps.events;
    this.uploadsRoot = deps.uploadsRoot;
    this.runsDir = deps.runsDir;
    this.adapterResolver = deps.adapterResolver;
    this.contextPacks = deps.contextPacks ?? new ContextPackManager();
    this.projectMemory = deps.projectMemory;
    this.hubRootDir = deps.hubRootDir ?? DEFAULT_HUB_ROOT;
  }

  private agentDisplayName(id: AgentId): string {
    return this.powerGate.getAgent(id).name;
  }

  private async withConversationLock<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.convLocks.get(conversationId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.convLocks.set(conversationId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.convLocks.get(conversationId) === tail) {
        this.convLocks.delete(conversationId);
      }
    }
  }

  private async abortAndSettleRuns(
    runs: ActiveRun[]
  ): Promise<{ interruptedMessageIds: string[]; partialExcerpt: string }> {
    const interruptedMessageIds = runs.map((r) => r.messageId);
    const partialParts = runs.map((r) => r.getPartialContent().trim()).filter(Boolean);
    const partialExcerpt = partialParts.join("\n").slice(-STEER_PARTIAL_CAP);

    for (const run of runs) {
      run.controller.abort();
    }
    const waitPromises = runs.map((r) => r.donePromise).filter((p): p is Promise<unknown> => Boolean(p));
    if (waitPromises.length > 0) {
      await Promise.race([
        Promise.allSettled(waitPromises),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, STEER_ABORT_WAIT_MS);
          t.unref?.();
        }),
      ]);
    }

    // Guarantee interrupted DB messages are persisted as "stopped" with partial excerpt
    for (const mid of interruptedMessageIds) {
      const m = this.db.getMessage(mid);
      if (m && m.status === "running") {
        const stopped = this.db.updateMessage(mid, {
          status: "stopped",
          content: m.content.trim() || partialExcerpt,
        });
        if (stopped) this.events.publish({ type: "message.upsert", message: stopped });
      }
    }

    return { interruptedMessageIds, partialExcerpt };
  }

  buildContextPrompt(
    conv: Conversation,
    targetAgentId: AgentId,
    capability: AgentCapability,
    opts: {
      latestUserText?: string;
      excludeMessageId?: string;
      quoteMessageId?: string | null;
      attachmentPaths?: string[];
      gitDiffExcerpt?: string | null;
      skillPrompt?: string;
      extraInstruction?: string;
    }
  ): string {
    const isForeignBrain = FOREIGN_BRAIN_SET.has(targetAgentId);
    const maxBudget = isForeignBrain ? MAX_FOREIGN_PROMPT_CHARS : MAX_DOMESTIC_PROMPT_CHARS;
    const agentName = this.agentDisplayName(targetAgentId);

    // 1. Persona (Protected)
    const personaBlock = isForeignBrain
      ? `你是受邀协助的外部技术与方案顾问「${agentName}」（纯只读分析模式，不修改本地文件）。请直接结合附带资料、项目上下文与用户问题，给出清晰、严谨、可直接落地的建议或方案，不要寒暄客套。`
      : capability === "chat_only"
        ? `你是 AgentDesk 本地工作台中的技术顾问「${agentName}」（纯只读模式，不修改本地文件）。直接针对用户目标给出简洁清晰的解答，不要寒暄或写冗长模板。`
        : [
            `你是 AgentDesk 本地干活工作台中的主力工程师「${agentName}」（工作目录：${conv.workDir}）。直接针对用户目标高效执行、改代码或解答，完成后简洁汇报做了什么与核心结论，不要寒暄或写冗长模板。`,
            AGENTDESK_TOOLS_HINT(this.hubRootDir),
            `【真实取证与成稿铁律】遇到 .pptx/.docx/.xlsx/.pdf 请用 parse 读取真实内容，严禁盲猜；若任务需要运行截图、网页/图表截图或生成 Word(.docx) 报告，必须真实运行并用 capture-cmd / capture-web 产出真图、用 build-docx 编译并用 verify-deliverable 校验通过，严禁写「[此处请自行插入截图]」等任何占位符或编造假路径！`,
          ].join("\n");

    // 2. Unified project rules / memory (Protected, capped at 2500 chars)
    const rawProjectMem = this.projectMemory?.read(conv.workDir)?.trim() ?? "";
    let memoryBlock = rawProjectMem
      ? `【项目规则与历史经验】\n${trimWithEllipsis(rawProjectMem, MAX_PROJECT_MEMORY_PROMPT_CHARS, "项目规则已截断")}`
      : "";

    // 3. Conversation transcript (Trimmable)
    const allMsgs = this.db
      .listMessages(conv.id)
      .filter((m) => (m.status === "done" || m.role === "user") && m.id !== opts.excludeMessageId);
    const existingSession = this.db.getAgentSession(conv.id, targetAgentId);
    const targetAdapter = this.adapterResolver(targetAgentId);
    const liveCfg = this.powerGate.getAgent(targetAgentId);
    const normCwd = capability === "chat_only" ? "" : path.resolve(conv.workDir).toLowerCase();
    const warmPrefix = `${conv.id}:${targetAgentId}:${capability}:${liveCfg.model || "default"}:${liveCfg.effort || "default"}:${normCwd}`;
    const adapterHasWarm =
      typeof targetAdapter?.hasWarmSession === "function"
        ? targetAdapter.hasWarmSession(warmPrefix)
        : true;
    let contextMsgs = allMsgs;
    let isIncremental = false;
    if (existingSession?.sessionId && existingSession.lastMessageId && adapterHasWarm) {
      const seenIdx = allMsgs.findIndex((m) => m.id === existingSession.lastMessageId);
      if (seenIdx >= 0 && seenIdx < allMsgs.length) {
        contextMsgs = allMsgs.slice(seenIdx + 1);
        isIncremental = true;
      }
    }
    const maxMsgs = isIncremental ? 10 : 14;
    const maxHistoryChars = isIncremental ? 4_500 : 8_000;
    const recent = contextMsgs.slice(-maxMsgs);
    const transcriptLines: string[] = [];
    let historyChars = 0;
    for (let i = recent.length - 1; i >= 0; i--) {
      const m = recent[i];
      const speaker =
        m.role === "user"
          ? m.isInterject
            ? "用户(插话纠偏)"
            : "用户"
          : m.agentId
            ? this.agentDisplayName(m.agentId)
            : "系统";
      const line = `[${speaker}]: ${m.content.slice(0, 1800)}`;
      if (historyChars + line.length > maxHistoryChars && transcriptLines.length > 0) break;
      transcriptLines.unshift(line);
      historyChars += line.length;
    }
    let historyBlock =
      transcriptLines.length > 0
        ? `${isIncremental ? "【自你上次回复后的增量消息】" : "【最近对话记录】"}\n${transcriptLines.join("\n\n")}`
        : "";

    // 4. Auto folder context (Trimmable; passes query for keyword-prioritized slicing!)
    const queryHint = opts.latestUserText?.trim() || opts.extraInstruction?.trim() || undefined;
    let folderCtxBlock =
      this.contextPacks.getAutoContextForTurn({
        conversationId: conv.id,
        workDir: conv.workDir,
        isForeignBrain,
        isIncrementalDomestic: isIncremental && !isForeignBrain,
        query: queryHint,
      }) ?? "";

    // 5. Quoted message (Protected)
    let quoteBlock = "";
    if (opts.quoteMessageId) {
      const quoted = this.db.getMessage(opts.quoteMessageId);
      if (quoted) {
        const qSpeaker =
          quoted.role === "user" ? "用户" : quoted.agentId ? this.agentDisplayName(quoted.agentId) : "系统";
        quoteBlock = `【用户引用的消息（来自 ${qSpeaker}）】\n${quoted.content.slice(0, 2000)}`;
      }
    }

    // 6. Parsed uploaded attachments (Protected — NEVER silently dropped!)
    let attachmentsBlock = "";
    if (opts.attachmentPaths && opts.attachmentPaths.length > 0) {
      const parsedAttachments = parseUploadedAttachments(opts.attachmentPaths, {
        isForeignBrain,
        totalMaxChars: isForeignBrain ? 12_000 : 10_000,
        perFileMaxChars: 5_000,
      });
      if (parsedAttachments.promptSection.trim()) {
        attachmentsBlock = parsedAttachments.promptSection.trim();
      }
    }

    // 7. Optional Git Diff excerpt for foreign brain (Protected — NEVER silently dropped!)
    let diffBlock = "";
    if (opts.gitDiffExcerpt && opts.gitDiffExcerpt.trim()) {
      diffBlock = `【当前工作区 Git 改动 Diff（只读参考）】\n${trimWithEllipsis(opts.gitDiffExcerpt.trim(), MAX_GIT_DIFF_PROMPT_CHARS, "Diff 已截断")}`;
    }

    // 8. Skill prompt (Protected)
    const skillBlock = opts.skillPrompt?.trim()
      ? `【激活技能指引】\n${opts.skillPrompt.trim().slice(0, 1200)}`
      : "";

    // 9. Tail task / latest user prompt (HIGHEST priority — NEVER dropped!)
    const tailTaskBlock = opts.extraInstruction
      ? `【当前任务指引】\n${opts.extraInstruction}`
      : opts.latestUserText
        ? `【用户最新要求】\n${opts.latestUserText}`
        : "";

    // Transport-aware budget allocation: trim history & folderCtx FIRST before touching protected blocks!
    const countTotal = () =>
      [
        personaBlock,
        memoryBlock,
        historyBlock,
        folderCtxBlock,
        quoteBlock,
        attachmentsBlock,
        diffBlock,
        skillBlock,
        tailTaskBlock,
      ]
        .filter(Boolean)
        .join("\n\n").length;

    const protectedLen = [
      personaBlock,
      memoryBlock,
      quoteBlock,
      attachmentsBlock,
      diffBlock,
      skillBlock,
      tailTaskBlock,
    ]
      .filter(Boolean)
      .join("\n\n").length;

    // Reserve separator overhead (up to 4 chars for two "\n\n" joins)
    const trimmableBudget = Math.max(0, maxBudget - protectedLen - 16);
    const trimmableTotal = historyBlock.length + folderCtxBlock.length;

    if (trimmableTotal > trimmableBudget) {
      if (trimmableBudget < 200) {
        historyBlock = "";
        folderCtxBlock = "";
      } else if (historyBlock && folderCtxBlock) {
        // Give at least 35% to history (newest lines) and up to 65% to query-sliced folder context
        const historyCap = Math.min(historyBlock.length, Math.max(400, Math.floor(trimmableBudget * 0.35)));
        const folderCap = Math.max(0, trimmableBudget - historyCap - 4);
        if (historyBlock.length > historyCap) {
          historyBlock = trimWithEllipsis(historyBlock, historyCap, "较早历史已精简");
        }
        if (folderCtxBlock.length > folderCap) {
          folderCtxBlock = folderCap >= 200 ? trimWithEllipsis(folderCtxBlock, folderCap, "项目目录切片已精简") : "";
        }
      } else if (historyBlock) {
        historyBlock = trimWithEllipsis(historyBlock, trimmableBudget, "较早历史已精简");
      } else if (folderCtxBlock) {
        folderCtxBlock = trimWithEllipsis(folderCtxBlock, trimmableBudget, "项目目录切片已精简");
      }
    }

    // Extreme fallback: if protected blocks alone exceed maxBudget, trim secondary protected blocks
    // (memory -> quote -> diff -> attachments) while ALWAYS keeping personaBlock & tailTaskBlock 100% intact!
    if (countTotal() > maxBudget) {
      const overflow = () => countTotal() - maxBudget;
      if (memoryBlock && overflow() > 0) {
        const keep = Math.max(300, memoryBlock.length - overflow());
        memoryBlock = trimWithEllipsis(memoryBlock, keep, "项目规则已精简");
      }
      if (quoteBlock && overflow() > 0) {
        const keep = Math.max(300, quoteBlock.length - overflow());
        quoteBlock = trimWithEllipsis(quoteBlock, keep, "引用内容已精简");
      }
      if (diffBlock && overflow() > 0) {
        const keep = Math.max(800, diffBlock.length - overflow());
        diffBlock = trimWithEllipsis(diffBlock, keep, "Diff 已精简");
      }
      if (attachmentsBlock && overflow() > 0) {
        const keep = Math.max(1200, attachmentsBlock.length - overflow());
        attachmentsBlock = trimWithEllipsis(attachmentsBlock, keep, "附件内容已精简");
      }
    }

    return [
      personaBlock,
      memoryBlock,
      historyBlock,
      folderCtxBlock,
      quoteBlock,
      attachmentsBlock,
      diffBlock,
      skillBlock,
      tailTaskBlock,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  async executeAgentTurn(options: ExecuteAgentTurnOptions): Promise<Message> {
    const agentCfg = this.powerGate.assertCallable(options.agentId);
    const adapter = this.adapterResolver(options.agentId);
    if (!adapter) {
      throw new Error(`${agentCfg.name} 当前没有可用的执行适配器`);
    }
    const conv = this.db.getConversation(options.conversationId);
    if (!conv) throw new Error("会话不存在");

    const isForeignBrain = FOREIGN_BRAIN_SET.has(options.agentId);
    const capability: AgentCapability = isForeignBrain
      ? "chat_only"
      : options.capabilityOverride ?? agentCfg.capability;
    const effectiveModelInit = options.modelOverride?.trim() || agentCfg.model || null;
    const effectiveEffortInit = options.effortOverride?.trim() || agentCfg.effort || null;
    const msg = this.db.insertMessage({
      conversationId: conv.id,
      role: "assistant",
      agentId: options.agentId,
      model: effectiveModelInit,
      effort: effectiveEffortInit,
      capability,
      status: "running",
      content: "",
      thinking: "",
      quoteMessageId: options.quoteMessageId ?? null,
    });
    this.events.publish({ type: "message.upsert", message: msg });

    // Register AbortController BEFORE spawning so stop/steer/power-off/delete cancels immediately!
    const controller = new AbortController();
    let accContent = "";
    const activeRun: ActiveRun = {
      messageId: msg.id,
      agentId: options.agentId,
      conversationId: conv.id,
      controller,
      isSilent: false,
      getPartialContent: () => accContent,
    };
    this.activeRuns.set(msg.id, activeRun);

    const runBody = async (): Promise<Message> => {
      let liveAgentCfg = agentCfg;
      try {
        if (controller.signal.aborted) {
          this.activeRuns.delete(msg.id);
          const stoppedMsg = this.db.updateMessage(msg.id, { status: "stopped" })!;
          this.events.publish({ type: "message.upsert", message: stoppedMsg });
          return stoppedMsg;
        }
        liveAgentCfg = this.powerGate.assertCallable(options.agentId);
      } catch (err) {
        this.activeRuns.delete(msg.id);
        const stoppedMsg = this.db.updateMessage(msg.id, {
          status: "stopped",
          errorText: err instanceof AgentPowerOffError ? err.message : null,
        })!;
        this.events.publish({ type: "message.upsert", message: stoppedMsg });
        return stoppedMsg;
      }

      const startedMs = Date.now();
      const runningMsg = this.db.updateMessage(msg.id, { status: "running" })!;
      this.events.publish({ type: "message.upsert", message: runningMsg });

      const logFile = path.join(this.runsDir, `${msg.id}.log`);
      const task = this.db.insertTask({
        conversationId: conv.id,
        messageId: msg.id,
        agentId: options.agentId,
        title: `${liveAgentCfg.name} (${capability === "work_chat" ? "Work+Chat" : "纯Chat"})`,
        status: "running",
        logPath: logFile,
      });
      this.events.publish({ type: "task.upsert", task });

      const effectiveWorkDir = options.workDirOverride?.trim() || conv.workDir;
      const resolvedPrompt = typeof options.prompt === "function" ? options.prompt() : options.prompt;
      const beforeSnap = capability === "work_chat" ? snapshotWorkDir(effectiveWorkDir) : null;
      const checkGitPorcelain =
        !options.workDirOverride &&
        !isForeignBrain &&
        capability === "work_chat" &&
        Boolean(beforeSnap && beforeSnap.size >= MAX_SCAN_ENTRIES);
      let beforeGitPorcelain: string | null = null;
      let accThinking = "";
      let steps = [...runningMsg.steps];
      const effectiveModel = options.modelOverride?.trim() || liveAgentCfg.model;
      const effectiveEffort = options.effortOverride?.trim() || liveAgentCfg.effort;
      let latestModel = effectiveModel ?? null;
      let latestUsage = runningMsg.usage ?? null;
      let errorText: string | null = null;
      let doneReceived = false;

      const convUploadDir =
        options.attachmentPaths && options.attachmentPaths.length > 0
          ? path.join(this.uploadsRoot, conv.id)
          : undefined;
      // Bind 1 persistent session per (conversation, agent) unless running in an isolated worktree sandbox
      const useRoomSession = !options.workDirOverride;
      const storedSession = useRoomSession ? this.db.getAgentSession(conv.id, options.agentId) : null;
      const sessionKey = useRoomSession ? `${conv.id}:${options.agentId}` : undefined;
      let capturedSessionId: string | null = null;

      try {
        if (checkGitPorcelain && !controller.signal.aborted) {
          beforeGitPorcelain = await getGitStatusPorcelain(effectiveWorkDir);
        }
        if (!controller.signal.aborted) {
          await adapter.run({
          prompt: resolvedPrompt,
          cwd: effectiveWorkDir,
          capability,
          model: effectiveModel,
          effort: effectiveEffort,
          sessionKey,
          resumeSessionId: storedSession?.sessionId ?? null,
          uploadDir: convUploadDir && fs.existsSync(convUploadDir) ? convUploadDir : undefined,
          logFile,
          signal: controller.signal,
          onEvent: (ev) => {
            if (controller.signal.aborted) return;
            if (ev.type === "model") {
              latestModel = ev.model;
            } else if (ev.type === "session") {
              capturedSessionId = ev.sessionId;
            } else if (ev.type === "delta") {
              accContent += ev.text;
              this.events.publish({
                type: "message.delta",
                conversationId: conv.id,
                messageId: msg.id,
                delta: ev.text,
              });
            } else if (ev.type === "thinking") {
              accThinking += ev.text;
              this.events.publish({
                type: "message.thinking",
                conversationId: conv.id,
                messageId: msg.id,
                delta: ev.text,
              });
            } else if (ev.type === "step" || ev.type === "retrying") {
              const stepText = ev.type === "retrying" ? ev.reason : ev.text;
              const step = { at: new Date().toISOString(), text: stepText };
              steps = [...steps, step];
              this.events.publish({
                type: "message.step",
                conversationId: conv.id,
                messageId: msg.id,
                step,
              });
            } else if (ev.type === "usage") {
              latestUsage = ev.usage;
            } else if (ev.type === "done") {
              doneReceived = true;
              if (ev.finalText) {
                if (!accContent.trim()) {
                  accContent = ev.finalText;
                } else if (ev.finalText.startsWith(accContent) && ev.finalText.length > accContent.length) {
                  const suffix = ev.finalText.slice(accContent.length);
                  accContent = ev.finalText;
                  this.events.publish({
                    type: "message.delta",
                    conversationId: conv.id,
                    messageId: msg.id,
                    delta: suffix,
                  });
                } else if (
                  ev.finalText.trim().length > accContent.trim().length &&
                  ev.finalText.includes(accContent.trim())
                ) {
                  accContent = ev.finalText;
                }
              }
            } else if (ev.type === "error") {
              errorText = ev.message;
            }
          },
        });
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          errorText = err instanceof Error ? err.message : String(err);
        }
      } finally {
        this.activeRuns.delete(msg.id);
      }

      const durationMs = Date.now() - startedMs;
      const aborted = controller.signal.aborted;
      const finalStatus = aborted ? "stopped" : errorText ? "error" : "done";
      const displayContent = options.displayTransform ? options.displayTransform(accContent) : accContent;

      let finalMsg = this.db.updateMessage(msg.id, {
        model: latestModel,
        status: finalStatus,
        content: displayContent.trim() || (doneReceived ? accContent : displayContent),
        thinking: accThinking.trim() ? accThinking : null,
        usage: latestUsage,
        steps,
        errorText: aborted ? null : errorText,
        durationMs,
      })!;
      this.events.publish({ type: "message.upsert", message: finalMsg });

      if (finalStatus === "done" && sessionKey) {
        this.db.upsertAgentSession(conv.id, options.agentId, {
          sessionId: capturedSessionId ?? storedSession?.sessionId ?? null,
          lastMessageId: finalMsg.id,
        });
      }

      const updatedTask = this.db.updateTask(task.id, {
        status: aborted ? "stopped" : errorText ? "error" : "done",
        finishedAt: new Date().toISOString(),
      })!;
      this.events.publish({ type: "task.upsert", task: updatedTask });

      // Diff workDir for work_chat runs and track created/modified/deleted files
      const turnFiles = options.recordedTurnFiles ?? new Set<string>();
      let deletedAny = false;
      if (beforeSnap && capability === "work_chat") {
        const afterSnap = snapshotWorkDir(effectiveWorkDir);
        const changed = diffWorkDir(beforeSnap, afterSnap);
        for (const k of beforeSnap.keys()) {
          if (!afterSnap.has(k)) {
            deletedAny = true;
            break;
          }
        }
        for (const f of changed) {
          const dedupKey = `${f.path.toLowerCase()}|${f.size}`;
          if (turnFiles.has(dedupKey)) continue;
          turnFiles.add(dedupKey);
          const art = this.db.insertArtifact({
            conversationId: conv.id,
            messageId: finalMsg.id,
            path: f.path,
            name: f.name,
            mime: f.mime,
            size: f.size,
            kind: "output",
          });
          this.events.publish({ type: "artifact.created", artifact: art });
        }
      }

      // Automatic Verify Gate: run project verifyCommand ONLY when THIS turn actually
      // created, modified, or deleted at least one file (never re-trigger on read-only Q&A
      // just because Git already had pre-existing dirty changes before the turn started)
      if (!options.workDirOverride && !isForeignBrain && capability === "work_chat" && finalStatus === "done") {
        const freshConv = this.db.getConversation(conv.id) ?? conv;
        const linkedProj =
          (freshConv.projectId ? this.db.getProject(freshConv.projectId) : null) ??
          this.db.findProjectByWorkDir(effectiveWorkDir);
        const verifyCmd = linkedProj?.verifyCommand?.trim() || "";
        if (verifyCmd) {
          let gitPorcelainChanged = false;
          if (turnFiles.size === 0 && !deletedAny && beforeGitPorcelain !== null) {
            try {
              const afterGitPorcelain = await getGitStatusPorcelain(effectiveWorkDir);
              gitPorcelainChanged = afterGitPorcelain !== null && afterGitPorcelain !== beforeGitPorcelain;
            } catch {
              gitPorcelainChanged = false;
            }
          }
          const hasChanges = turnFiles.size > 0 || deletedAny || gitPorcelainChanged;
          if (hasChanges) {
            const gateStep = { at: new Date().toISOString(), text: `🛡️ 自动运行验证门禁：${verifyCmd}` };
            steps = [...steps, gateStep];
            this.events.publish({
              type: "message.step",
              conversationId: conv.id,
              messageId: finalMsg.id,
              step: gateStep,
            });
            try {
              const vr = await runShellCommand(effectiveWorkDir, verifyCmd, AUTO_VERIFY_TIMEOUT_MS);
              const combinedOut = [vr.stdout.trim(), vr.stderr.trim()].filter(Boolean).join("\n");
              const verifyGate: MessageVerifyGate = {
                command: verifyCmd,
                passed: vr.ok,
                exitCode: vr.timedOut ? null : vr.exitCode,
                durationMs: vr.durationMs,
                output:
                  combinedOut.length > AUTO_VERIFY_OUTPUT_CAP
                    ? combinedOut.slice(-AUTO_VERIFY_OUTPUT_CAP)
                    : combinedOut,
              };
              finalMsg = this.db.updateMessage(finalMsg.id, { verifyGate, steps }) ?? finalMsg;
              this.events.publish({ type: "message.upsert", message: finalMsg });
            } catch (err) {
              const verifyGate: MessageVerifyGate = {
                command: verifyCmd,
                passed: false,
                exitCode: null,
                durationMs: 0,
                output: err instanceof Error ? err.message : String(err),
              };
              finalMsg = this.db.updateMessage(finalMsg.id, { verifyGate, steps }) ?? finalMsg;
              this.events.publish({ type: "message.upsert", message: finalMsg });
            }
          }
        }
      }

      const updatedConv = this.db.getConversation(conv.id);
      if (updatedConv) {
        this.events.publish({ type: "conversation.upsert", conversation: updatedConv });
      }
      return finalMsg;
    };

    const p = runBody();
    activeRun.donePromise = p;
    return p;
  }

  /**
   * Silent judge/helper turn: invokes the agent adapter (respecting PowerGate, model/effort override,
   * and conversation abort) WITHOUT inserting a visible bubble into chat history.
   */
  async runSilentPrompt(options: {
    conversationId: string;
    agentId: AgentId;
    prompt: string;
    modelOverride?: string;
    effortOverride?: string;
    attachmentPaths?: string[];
  }): Promise<{
    content: string;
    model: string | null;
    effort: string | null;
    durationMs: number;
    status: "done" | "error" | "stopped";
    errorText: string | null;
  }> {
    const liveAgentCfg = this.powerGate.assertCallable(options.agentId);
    const adapter = this.adapterResolver(options.agentId);
    if (!adapter) {
      throw new Error(`${liveAgentCfg.name} 当前没有可用的执行适配器`);
    }
    const conv = this.db.getConversation(options.conversationId);
    if (!conv) throw new Error("会话不存在");

    const runKey = `silent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const controller = new AbortController();
    let accContent = "";
    this.activeRuns.set(runKey, {
      messageId: runKey,
      agentId: options.agentId,
      conversationId: conv.id,
      controller,
      isSilent: true,
      getPartialContent: () => accContent,
    });

    const startedMs = Date.now();
    const effectiveModel = options.modelOverride?.trim() || liveAgentCfg.model;
    const effectiveEffort = options.effortOverride?.trim() || liveAgentCfg.effort;
    let latestModel = effectiveModel ?? null;
    let errorText: string | null = null;
    const logFile = path.join(this.runsDir, `${runKey}.log`);
    const convUploadDir =
      options.attachmentPaths && options.attachmentPaths.length > 0
        ? path.join(this.uploadsRoot, conv.id)
        : undefined;

    try {
      await adapter.run({
        prompt: options.prompt,
        cwd: conv.workDir,
        capability: "chat_only",
        model: effectiveModel,
        effort: effectiveEffort,
        uploadDir: convUploadDir && fs.existsSync(convUploadDir) ? convUploadDir : undefined,
        logFile,
        signal: controller.signal,
        onEvent: (ev) => {
          if (controller.signal.aborted) return;
          if (ev.type === "model") latestModel = ev.model;
          else if (ev.type === "delta") accContent += ev.text;
          else if (ev.type === "done" && ev.finalText) {
            if (!accContent.trim() || (ev.finalText.startsWith(accContent) && ev.finalText.length > accContent.length)) {
              accContent = ev.finalText;
            }
          }
          else if (ev.type === "error") errorText = ev.message;
        },
      });
    } catch (err) {
      if (!controller.signal.aborted) {
        errorText = err instanceof Error ? err.message : String(err);
      }
    } finally {
      this.activeRuns.delete(runKey);
    }

    const aborted = controller.signal.aborted;
    return {
      content: accContent.trim(),
      model: latestModel,
      effort: effectiveEffort ?? null,
      durationMs: Date.now() - startedMs,
      status: aborted ? "stopped" : errorText ? "error" : "done",
      errorText: aborted ? null : errorText,
    };
  }

  private resolveSingleTarget(conv: Conversation, text: string, explicitTarget?: AgentId): AgentId {
    const online = this.powerGate.onlineAgentIds();

    // 1. Explicit targetAgentId (e.g. "💡 问外脑" or MCP explicit worker)
    if (explicitTarget) {
      this.powerGate.assertCallable(explicitTarget);
      return explicitTarget;
    }

    // 2. Leading @Agent mention shortcut
    const leading = parseLeadingMention(text, online);
    if (leading) {
      if (!leading.online) {
        const name = this.agentDisplayName(leading.agentId);
        throw new Error(
          `你 @ 的 ${name} 当前处于断电关闭状态（服务重启后国外 AI 会自动复位关闭）。请先点右上角「⚡ 电源」将其通电开启，再重新发送。`
        );
      }
      return leading.agentId;
    }

    // 3. Conversation's primaryWorker, falling back to the other online domestic worker
    if (online.includes(conv.primaryWorker)) {
      return conv.primaryWorker;
    }
    const fallbackDomestic = DOMESTIC_AGENTS.find((id) => online.includes(id));
    if (fallbackDomestic) {
      return fallbackDomestic;
    }

    throw new Error("当前没有已启动的国内主力干将，请先点击右上角「⚡ 电源」启动豆包或 WorkBuddy");
  }

  async sendUserMessage(
    conversationId: string,
    input: SendMessageInput
  ): Promise<{ userMessage: Message; targets: AgentId[]; done: Promise<Message[]> }> {
    return this.withConversationLock(conversationId, () => this.sendUserMessageUnlocked(conversationId, input));
  }

  private async sendUserMessageUnlocked(
    conversationId: string,
    input: SendMessageInput
  ): Promise<{ userMessage: Message; targets: AgentId[]; done: Promise<Message[]> }> {
    const conv = this.db.getConversation(conversationId);
    if (!conv) throw new Error("会话不存在");

    const text = input.text.trim();
    if (!text && (!input.attachmentIds || input.attachmentIds.length === 0)) {
      throw new Error("消息内容不能为空");
    }

    // Strictly single-agent targeting — NEVER broadcasts to all online agents!
    const targetAgentId = this.resolveSingleTarget(conv, text, input.targetAgentId);
    let agent = this.powerGate.assertCallable(targetAgentId);

    // Avoid spawning two colliding turns on the same agent/warm session in this conversation
    const collidingRuns: ActiveRun[] = [];
    for (const run of this.activeRuns.values()) {
      if (
        !run.isSilent &&
        !run.controller.signal.aborted &&
        run.conversationId === conversationId &&
        run.agentId === targetAgentId
      ) {
        collidingRuns.push(run);
      }
    }
    if (collidingRuns.length > 0) {
      await this.abortAndSettleRuns(collidingRuns);
      agent = this.powerGate.assertCallable(targetAgentId);
    }

    const isForeignBrain = FOREIGN_BRAIN_SET.has(targetAgentId);
    const effectiveCapability: AgentCapability = isForeignBrain ? "chat_only" : agent.capability;

    const userMessage = this.db.insertMessage({
      conversationId,
      role: "user",
      content: text,
      quoteMessageId: input.quoteMessageId ?? null,
      isInterject: input.isInterject ?? false,
      sourceChannel: input.sourceChannel ?? "web",
    });
    this.events.publish({ type: "message.upsert", message: userMessage });

    // Auto-title untitled conversations from first user message
    if ((conv.title === "新任务" || conv.title === "新话题" || !conv.title.trim()) && text) {
      const autoTitle = text.replace(/@[\u4e00-\u9fa5A-Za-z0-9_-]+/g, "").trim().slice(0, 24) || "新任务";
      const renamed = this.db.updateConversation(conv.id, { title: autoTitle });
      if (renamed) this.events.publish({ type: "conversation.upsert", conversation: renamed });
    }

    const attached =
      input.attachmentIds && input.attachmentIds.length > 0
        ? this.db.attachArtifactsToMessage(input.attachmentIds, conv.id, userMessage.id)
        : [];
    for (const art of attached) {
      this.events.publish({ type: "artifact.created", artifact: art });
    }
    const attachmentPaths = attached.map((a) => a.path);

    // Optional current Git working tree diff excerpt for foreign brain consultation
    let gitDiffExcerpt: string | null = null;
    if (input.includeDiff && isForeignBrain) {
      try {
        const repoInfo = await inspectGitRepo(conv.workDir);
        if (repoInfo.isGitRepo && repoInfo.repoRoot) {
          const diff = await getWorktreeDiff(repoInfo.repoRoot, "HEAD");
          if (!diff.clean && diff.rawDiff.trim()) {
            const summaryLine = `分支 ${repoInfo.branch || "HEAD"} · ${diff.files.length} 个文件 (+${diff.totalAdditions}/-${diff.totalDeletions}): ${diff.files.map((f) => f.path).slice(0, 15).join(", ")}`;
            gitDiffExcerpt = `${summaryLine}\n\`\`\`diff\n${diff.rawDiff.slice(0, MAX_GIT_DIFF_PROMPT_CHARS)}\n\`\`\``;
          }
        }
      } catch {
        // Ignore git inspection error gracefully
      }
    }

    const recordedTurnFiles = new Set<string>();
    const turnPromise = this.executeAgentTurn({
      conversationId: conv.id,
      agentId: targetAgentId,
      capabilityOverride: effectiveCapability,
      prompt: () => {
        const freshConv = this.db.getConversation(conv.id)!;
        return this.buildContextPrompt(freshConv, targetAgentId, effectiveCapability, {
          latestUserText: text,
          excludeMessageId: userMessage.id,
          quoteMessageId: input.quoteMessageId,
          attachmentPaths,
          gitDiffExcerpt,
          skillPrompt: input.skillPrompt,
        });
      },
      quoteMessageId: input.quoteMessageId,
      attachmentPaths,
      recordedTurnFiles,
    });

    return {
      userMessage,
      targets: [targetAgentId],
      done: Promise.all([turnPromise]),
    };
  }

  /**
   * Mid-flight steering: aborts any running assistant turn in this conversation (capturing partial excerpt),
   * inserts the user's interject message + attachments, and immediately resumes with the same agent
   * preserving already-completed work. Falls back cleanly to sendUserMessage if nothing is running.
   */
  async steerConversation(
    conversationId: string,
    input: SteerConversationInput
  ): Promise<{
    userMessage: Message;
    targets: AgentId[];
    steered: boolean;
    interruptedMessageIds: string[];
    done: Promise<Message[]>;
  }> {
    return this.withConversationLock(conversationId, () => this.steerConversationUnlocked(conversationId, input));
  }

  private async steerConversationUnlocked(
    conversationId: string,
    input: SteerConversationInput
  ): Promise<{
    userMessage: Message;
    targets: AgentId[];
    steered: boolean;
    interruptedMessageIds: string[];
    done: Promise<Message[]>;
  }> {
    const conv = this.db.getConversation(conversationId);
    if (!conv) throw new Error("会话不存在");

    const text = input.text.trim();
    if (!text && (!input.attachmentIds || input.attachmentIds.length === 0)) {
      throw new Error("插话内容不能为空");
    }

    const runningTurns: ActiveRun[] = [];
    for (const run of this.activeRuns.values()) {
      if (!run.isSilent && !run.controller.signal.aborted && run.conversationId === conversationId) {
        runningTurns.push(run);
      }
    }

    // Fallback cleanly to normal sendUserMessage if nothing is currently running
    if (runningTurns.length === 0) {
      const normal = await this.sendUserMessageUnlocked(conversationId, {
        text,
        attachmentIds: input.attachmentIds,
        sourceChannel: input.sourceChannel,
      });
      return {
        ...normal,
        steered: false,
        interruptedMessageIds: [],
      };
    }

    const targetAgentId = runningTurns[0].agentId;
    const { interruptedMessageIds, partialExcerpt } = await this.abortAndSettleRuns(runningTurns);

    const agent = this.powerGate.assertCallable(targetAgentId);
    const isForeignBrain = FOREIGN_BRAIN_SET.has(targetAgentId);
    const effectiveCapability: AgentCapability = isForeignBrain ? "chat_only" : agent.capability;

    const userMessage = this.db.insertMessage({
      conversationId,
      role: "user",
      content: text,
      isInterject: true,
      sourceChannel: input.sourceChannel ?? "web",
    });
    this.events.publish({ type: "message.upsert", message: userMessage });

    const attached =
      input.attachmentIds && input.attachmentIds.length > 0
        ? this.db.attachArtifactsToMessage(input.attachmentIds, conv.id, userMessage.id)
        : [];
    for (const art of attached) {
      this.events.publish({ type: "artifact.created", artifact: art });
    }
    const attachmentPaths = attached.map((a) => a.path);

    const partialSection = partialExcerpt
      ? `\n\n【上一轮中止前已输出摘要】\n${partialExcerpt}`
      : "";
    const extraInstruction =
      `【中途纠偏指令】你上一轮任务执行到一半被用户打断并补充了最新要求。请保留工作目录中已完成的正确改动，结合刚才的进展与用户最新要求直接继续推进，不要推倒重做。${partialSection}\n\n【用户最新纠偏要求】\n${text}`;

    const recordedTurnFiles = new Set<string>();
    const followUp = this.executeAgentTurn({
      conversationId: conv.id,
      agentId: targetAgentId,
      capabilityOverride: effectiveCapability,
      prompt: () => {
        const freshConv = this.db.getConversation(conv.id)!;
        return this.buildContextPrompt(freshConv, targetAgentId, effectiveCapability, {
          latestUserText: text,
          excludeMessageId: userMessage.id,
          attachmentPaths,
          extraInstruction,
        });
      },
      attachmentPaths,
      recordedTurnFiles,
    });

    return {
      userMessage,
      targets: [targetAgentId],
      steered: true,
      interruptedMessageIds,
      done: Promise.all([followUp]),
    };
  }

  /** Re-run a single assistant message's agent turn without disturbing anything else. */
  retryMessage(messageId: string, modelOverride?: string): { done: Promise<Message> } {
    const oldMsg = this.db.getMessage(messageId);
    if (!oldMsg || oldMsg.role !== "assistant" || !oldMsg.agentId) {
      throw new Error("只能重试 AI 回复消息");
    }
    const conv = this.db.getConversation(oldMsg.conversationId);
    if (!conv) throw new Error("会话不存在");
    const agent = this.powerGate.assertCallable(oldMsg.agentId);

    const all = this.db.listMessages(conv.id);
    const idx = all.findIndex((m) => m.id === oldMsg.id);
    const prevUser = [...all.slice(0, idx >= 0 ? idx : all.length)].reverse().find((m) => m.role === "user");
    const isForeignBrain = FOREIGN_BRAIN_SET.has(oldMsg.agentId);
    const capability: AgentCapability = isForeignBrain ? "chat_only" : oldMsg.capability ?? agent.capability;
    if (modelOverride) {
      this.db.clearAgentSessions(conv.id, oldMsg.agentId);
    }

    const done = this.executeAgentTurn({
      conversationId: conv.id,
      agentId: oldMsg.agentId,
      prompt: () => {
        const freshConv = this.db.getConversation(conv.id)!;
        return this.buildContextPrompt(freshConv, oldMsg.agentId!, capability, {
          latestUserText: prevUser?.content,
          excludeMessageId: oldMsg.id,
          quoteMessageId: oldMsg.quoteMessageId,
        });
      },
      capabilityOverride: capability,
      modelOverride,
      quoteMessageId: oldMsg.quoteMessageId,
    });
    return { done };
  }

  /** One-click handoff: pass a Foreign Brain / suggestion message straight to a Domestic Worker to execute. */
  handoffMessageToWorker(messageId: string, targetAgentId?: AgentId): { done: Promise<Message> } {
    const sourceMsg = this.db.getMessage(messageId);
    if (!sourceMsg) throw new Error("原消息不存在");
    const conv = this.db.getConversation(sourceMsg.conversationId);
    if (!conv) throw new Error("会话不存在");
    const resolvedTarget: AgentId = targetAgentId ?? conv.primaryWorker;
    this.powerGate.assertCallable(resolvedTarget);

    const srcName =
      sourceMsg.role === "user" ? "我" : sourceMsg.agentId ? this.agentDisplayName(sourceMsg.agentId) : "系统";
    const userNote = this.db.insertMessage({
      conversationId: conv.id,
      role: "user",
      content: `请「${this.agentDisplayName(resolvedTarget)}」采纳 ${srcName} 的上述方案并直接落地执行。`,
      quoteMessageId: sourceMsg.id,
      sourceChannel: "web",
    });
    this.events.publish({ type: "message.upsert", message: userNote });

    const done = this.executeAgentTurn({
      conversationId: conv.id,
      agentId: resolvedTarget,
      prompt: () => {
        const freshConv = this.db.getConversation(conv.id)!;
        return this.buildContextPrompt(freshConv, resolvedTarget, "work_chat", {
          quoteMessageId: sourceMsg.id,
          extraInstruction: `用户已决定采纳上述「${srcName}」提出的方案/思路，请你立即在工作目录（${freshConv.workDir}）落地执行，完成后简洁汇报做了什么与核心结果。`,
        });
      },
      capabilityOverride: "work_chat",
      quoteMessageId: sourceMsg.id,
    });
    return { done };
  }

  listBusyAgents(conversationId?: string): AgentId[] {
    const set = new Set<AgentId>();
    for (const run of this.activeRuns.values()) {
      if (conversationId && run.conversationId !== conversationId) continue;
      set.add(run.agentId);
    }
    return [...set];
  }

  stopMessage(messageId: string): boolean {
    const active = this.activeRuns.get(messageId);
    if (!active) return false;
    active.controller.abort();
    return true;
  }

  abortConversation(conversationId: string): void {
    for (const run of this.activeRuns.values()) {
      if (run.conversationId === conversationId) {
        run.controller.abort();
      }
    }
  }

  resetWarmSessions(conversationId: string): void {
    this.db.clearAgentSessions(conversationId);
    for (const agent of this.powerGate.listAgents()) {
      this.adapterResolver(agent.id)?.closeByPrefix?.(`${conversationId}:`);
    }
  }

  abortAgent(agentId: AgentId): void {
    for (const run of this.activeRuns.values()) {
      if (run.agentId === agentId) {
        run.controller.abort();
      }
    }
  }
}
