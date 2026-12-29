import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CliAdapter } from "./adapters/types.ts";
import { diffWorkDir, snapshotWorkDir } from "./artifacts.ts";
import { buildOneShotBriefPrompt, ContextPackManager } from "./contextPack.ts";
import { HALL_ID, HubDb } from "./db.ts";
import { AGENTDESK_TOOLS_HINT } from "./deliverableTools.ts";
import { EventBus } from "./events.ts";
import { AgentPowerOffError, PowerGate } from "./powerGate.ts";
import type {
  AgentCapability,
  AgentId,
  Conversation,
  Message,
  ModeratorMessageMeta,
  SourceChannel,
} from "./types.ts";

const MENTION_ALIASES: Record<string, AgentId | "ALL"> = {
  豆包: "doubao",
  doubao: "doubao",
  workbuddy: "workbuddy",
  codebuddy: "workbuddy",
  trae: "trae",
  claude: "claude",
  chatgpt: "chatgpt",
  gpt: "chatgpt",
  gemini: "gemini",
  grok: "grok",
  全体在线: "ALL",
  全体: "ALL",
  all: "ALL",
};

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
    if (mapped === "ALL") {
      for (const id of onlineAgentIds) {
        if (!pickedOnline.includes(id)) pickedOnline.push(id);
      }
    } else if (onlineSet.has(mapped)) {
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
  hubRootDir?: string;
}

export interface SendMessageInput {
  text: string;
  targetAgents?: AgentId[];
  quoteMessageId?: string | null;
  attachmentIds?: string[];
  skillPrompt?: string;
  sourceChannel?: SourceChannel;
  isInterject?: boolean;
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
  moderatorMeta?: ModeratorMessageMeta | null;
  isProactive?: boolean;
  displayTransform?: (raw: string) => string;
  attachmentPaths?: string[];
  recordedTurnFiles?: Set<string>;
}

interface ActiveRun {
  messageId: string;
  agentId: AgentId;
  conversationId: string;
  controller: AbortController;
}

const FOREIGN_BRAIN_SET: ReadonlySet<AgentId> = new Set(["chatgpt", "claude", "gemini", "grok"]);
const DEFAULT_HUB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export class ChatEngine {
  private readonly db: HubDb;
  private readonly powerGate: PowerGate;
  private readonly events: EventBus;
  private readonly uploadsRoot: string;
  private readonly runsDir: string;
  private readonly adapterResolver: (id: AgentId) => CliAdapter | null;
  private readonly contextPacks: ContextPackManager;
  private readonly hubRootDir: string;
  private readonly activeRuns = new Map<string, ActiveRun>();

  constructor(deps: ChatEngineDeps) {
    this.db = deps.db;
    this.powerGate = deps.powerGate;
    this.events = deps.events;
    this.uploadsRoot = deps.uploadsRoot;
    this.runsDir = deps.runsDir;
    this.adapterResolver = deps.adapterResolver;
    this.contextPacks = deps.contextPacks ?? new ContextPackManager();
    this.hubRootDir = deps.hubRootDir ?? DEFAULT_HUB_ROOT;
  }

  /**
   * Quota-saver: when a foreign free web brain is about to be called on a folder containing
   * large PPTX/DOCX/PDF/XLSX documents (>5500 chars), silently condense them ONCE via an
   * already-powered-ON domestic high-quota worker (doubao / workbuddy) and cache by file mtime!
   * Strictly NEVER wakes any OFF agent.
   */
  async prepareForeignBrainBriefIfNeeded(
    conv: Conversation,
    targetAgents: readonly AgentId[],
    goalHint?: string
  ): Promise<void> {
    if (!targetAgents.some((id) => FOREIGN_BRAIN_SET.has(id))) return;
    if (this.contextPacks.get(conv.id)) return;

    const inspected = this.contextPacks.inspectAutoFolder(conv.workDir);
    if (!inspected.sig || !inspected.fullRichPack || inspected.fullRichPack.totalChars <= 5500) {
      return;
    }
    if (this.contextPacks.getAutoBrief(inspected.sig)) return;

    const compressorId: AgentId | undefined = (["doubao", "workbuddy"] as const).find((id) => {
      try {
        const a = this.powerGate.getAgent(id);
        return !a.locked && a.power === "on";
      } catch {
        return false;
      }
    });
    if (!compressorId) return;

    try {
      const prompt = buildOneShotBriefPrompt(inspected.fullRichPack, goalHint);
      const res = await this.runSilentPrompt({
        conversationId: conv.id,
        agentId: compressorId,
        prompt,
      });
      if (res.status === "done" && res.content.trim().length >= 80) {
        this.contextPacks.setAutoBrief(inspected.sig, res.content.trim().slice(0, 3200), compressorId);
      }
    } catch {
      // Fall back seamlessly to direct local 0-quota extraction
    }
  }

  private agentDisplayName(id: AgentId): string {
    return this.powerGate.getAgent(id).name;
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
      skillPrompt?: string;
      extraInstruction?: string;
    }
  ): string {
    const parts: string[] = [];
    const agentName = this.agentDisplayName(targetAgentId);

    parts.push(
      capability === "chat_only"
        ? `你是「${agentName}」，正在一个实时多 AI 群聊中（纯 Chat 模式，严禁修改任何本地文件或执行写命令）。\n【群聊说话风格铁律】像真人在微信/群聊里说话一样自然、直接、有观点！日常闲聊/讨论/辩论每次控制在 3~6 句话（约 120~260 字），禁止写长篇大论、禁止套「一、前置定义 / 二、核心论点」这种论文/汇报模板和大表格（除非用户明确要求写长文）。`
        : [
            `你是「${agentName}」，正在一个实时多 AI 群聊中（拥有 Work+Chat 工具权限，工作目录：${conv.workDir}）。`,
            `【群聊说话风格铁律】① 先判断用户意图：如果用户只是聊天、问看法、讨论或辩论，并没有让你改文件或写代码，就**像真人群聊一样自然简短地聊（控制在 3~6 句话、约 120~260 字）**，千万别端着工作汇报腔写两三千字长文！② 只有当用户明确要求写代码、改文件、生成文档或排查项目时，才调用工具干活，并在聊天里精炼汇报改了什么和核心结论。`,
            AGENTDESK_TOOLS_HINT(this.hubRootDir),
            `【真实取证与成稿铁律】遇到 .pptx/.docx/.xlsx/.pdf 请用 parse 读取真实内容，严禁盲猜；若任务需要运行截图、网页/图表截图或生成 Word(.docx) 报告，必须真实运行并用 capture-cmd / capture-web 产出真图、用 build-docx 编译并用 verify-deliverable 校验通过，严禁写「[此处请自行插入截图]」等任何占位符或编造假路径！`,
          ].join("\n")
    );

    const memories = this.db.listMemories(conv.id);
    if (memories.length > 0) {
      parts.push(
        "【相关记忆与约束】\n" +
          memories.map((m) => `- (${m.scope === "global" ? "全局" : "本话题"}) ${m.content}`).join("\n")
      );
    }

    if (conv.board?.trim()) {
      parts.push(`【群公告 / 课题活白板】\n${conv.board.trim().slice(0, 1500)}`);
    }

    if (conv.branchSummary) {
      parts.push(`【前情分支摘要】\n${conv.branchSummary}`);
    }

    // Bounded group history from SQLite (incremental delta if this AI already has a warm session in this room!)
    let allMsgs = this.db
      .listMessages(conv.id)
      .filter((m) => (m.status === "done" || m.role === "user") && m.id !== opts.excludeMessageId);
    if (conv.isHall) {
      const archive = this.db.getLatestHallArchive();
      if (archive) {
        const idx = allMsgs.findIndex((m) => m.id === archive.boundaryMessageId);
        if (idx >= 0) allMsgs = allMsgs.slice(idx + 1);
      }
    }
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
    const maxMsgs = isIncremental ? 10 : conv.isHall ? 10 : 14;
    const maxChars = isIncremental ? 4_500 : conv.isHall ? 7_500 : 10_000;
    const recent = contextMsgs.slice(-maxMsgs);
    const transcriptLines: string[] = [];
    let totalChars = 0;
    for (let i = recent.length - 1; i >= 0; i--) {
      const m = recent[i];
      const speaker = m.role === "user" ? (m.isInterject ? "用户(插话)" : "用户") : m.agentId ? this.agentDisplayName(m.agentId) : "系统";
      const line = `[${speaker}]: ${m.content.slice(0, 1800)}`;
      if (totalChars + line.length > maxChars && transcriptLines.length > 0) break;
      transcriptLines.unshift(line);
      totalChars += line.length;
    }
    if (transcriptLines.length > 0) {
      parts.push(
        (isIncremental ? "【自你上次发言后的增量新消息】\n" : "【群聊上下文】\n") +
          transcriptLines.join("\n\n")
      );
    }

    const isForeignBrain = FOREIGN_BRAIN_SET.has(targetAgentId);
    const autoFolderCtx = this.contextPacks.getAutoContextForTurn({
      conversationId: conv.id,
      workDir: conv.workDir,
      isForeignBrain,
      isIncrementalDomestic: isIncremental && !isForeignBrain,
    });
    if (autoFolderCtx) {
      parts.push(autoFolderCtx);
    }

    if (opts.quoteMessageId) {
      const quoted = this.db.getMessage(opts.quoteMessageId);
      if (quoted) {
        const qSpeaker = quoted.role === "user" ? "用户" : quoted.agentId ? this.agentDisplayName(quoted.agentId) : "系统";
        parts.push(`【用户特别引用的消息（来自 ${qSpeaker}）】\n${quoted.content.slice(0, 2000)}`);
      }
    }

    if (opts.attachmentPaths && opts.attachmentPaths.length > 0) {
      parts.push("【本次附带的本地文件（仅只读参考）】\n" + opts.attachmentPaths.map((p) => `- ${p}`).join("\n"));
    }

    if (opts.skillPrompt) {
      parts.push(`【激活技能指引】\n${opts.skillPrompt.slice(0, 1200)}`);
    }

    if (opts.extraInstruction) {
      parts.push(`【当前任务指引】\n${opts.extraInstruction}`);
    } else if (opts.latestUserText) {
      parts.push(`【请回复最新消息】\n${opts.latestUserText}`);
    }

    // Hard cap safely below Windows CreateProcessW 32,767 char limit
    const joined = parts.join("\n\n");
    return joined.length > 20_000 ? `${joined.slice(0, 19_980)}\n...(已截断)` : joined;
  }

  async executeAgentTurn(options: ExecuteAgentTurnOptions): Promise<Message> {
    const agentCfg = this.powerGate.assertCallable(options.agentId);
    const adapter = this.adapterResolver(options.agentId);
    if (!adapter) {
      throw new Error(`${agentCfg.name} 当前没有可用的执行适配器`);
    }
    const conv = this.db.getConversation(options.conversationId);
    if (!conv) throw new Error("会话不存在");

    const capability = options.capabilityOverride ?? agentCfg.capability;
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
      moderatorMeta: options.moderatorMeta ?? null,
      isProactive: Boolean(options.isProactive),
    });
    this.events.publish({ type: "message.upsert", message: msg });

    // Register AbortController BEFORE enqueueing so stop/power-off/delete cancels queued runs immediately!
    const controller = new AbortController();
    this.activeRuns.set(msg.id, {
      messageId: msg.id,
      agentId: options.agentId,
      conversationId: conv.id,
      controller,
    });

    const runBody = async (): Promise<Message> => {
      // Re-verify abort & PowerGate invariant right before spawning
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
      let accContent = "";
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
      // Always bind 1 persistent session per (conversation, agent) unless running in an isolated worktree sandbox,
      // so Captain / Moderator / normal chat in the same topic all share one conversation instead of spawning "新对话" spam.
      const useRoomSession = !options.workDirOverride;
      const storedSession = useRoomSession ? this.db.getAgentSession(conv.id, options.agentId) : null;
      const sessionKey = useRoomSession ? `${conv.id}:${options.agentId}` : undefined;
      let capturedSessionId: string | null = null;

      try {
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
              if (ev.finalText && !accContent.trim()) {
                accContent = ev.finalText;
              }
            } else if (ev.type === "error") {
              errorText = ev.message;
            }
          },
        });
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

      const finalMsg = this.db.updateMessage(msg.id, {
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

      // Persist warm/resume session pointer on clean completion so next turn is fast & continuous!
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

      // Diff workDir for work_chat runs, deduplicating files already claimed by sibling concurrent runs
      if (beforeSnap && capability === "work_chat") {
        const afterSnap = snapshotWorkDir(effectiveWorkDir);
        const changed = diffWorkDir(beforeSnap, afterSnap);
        for (const f of changed) {
          const dedupKey = `${f.path.toLowerCase()}|${f.size}`;
          if (options.recordedTurnFiles) {
            if (options.recordedTurnFiles.has(dedupKey)) continue;
            options.recordedTurnFiles.add(dedupKey);
          }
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

      const updatedConv = this.db.getConversation(conv.id);
      if (updatedConv) {
        this.events.publish({ type: "conversation.upsert", conversation: updatedConv });
      }
      return finalMsg;
    };

    // Always run concurrently — zero serial waiting!
    return runBody();
  }

  /**
   * Silent director turn: invokes the agent adapter (respecting PowerGate, model/effort override,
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
    this.activeRuns.set(runKey, {
      messageId: runKey,
      agentId: options.agentId,
      conversationId: conv.id,
      controller,
    });

    const startedMs = Date.now();
    const effectiveModel = options.modelOverride?.trim() || liveAgentCfg.model;
    const effectiveEffort = options.effortOverride?.trim() || liveAgentCfg.effort;
    let latestModel = effectiveModel ?? null;
    let accContent = "";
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
          else if (ev.type === "done" && ev.finalText && !accContent.trim()) accContent = ev.finalText;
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

  async sendUserMessage(
    conversationId: string,
    input: SendMessageInput
  ): Promise<{ userMessage: Message; targets: AgentId[]; done: Promise<Message[]> }> {
    const conv = this.db.getConversation(conversationId);
    if (!conv) throw new Error("会话不存在");

    const text = input.text.trim();
    if (!text && (!input.attachmentIds || input.attachmentIds.length === 0)) {
      throw new Error("消息内容不能为空");
    }

    const online = this.powerGate.onlineAgentIds();
    const { online: mentionedOnline, offline: mentionedOffline } = parseMentionsDetailed(text, online);
    if (mentionedOnline.length === 0 && mentionedOffline.length > 0) {
      const names = mentionedOffline.map((id) => this.agentDisplayName(id)).join("、");
      throw new Error(
        `你 @ 的 ${names} 当前处于断电关闭状态（服务重启后国外 AI 会自动复位关闭）。请先点右上角「⚡ 电源」将其通电开启，再重新发送。`
      );
    }

    let targets: AgentId[];
    if (mentionedOnline.length > 0) {
      targets = mentionedOnline;
    } else if (input.targetAgents && input.targetAgents.length > 0) {
      targets = input.targetAgents.filter((id) => online.includes(id));
    } else if (conv.kind === "dm" && conv.dmAgentId) {
      if (!online.includes(conv.dmAgentId)) {
        const dmName = this.agentDisplayName(conv.dmAgentId);
        throw new Error(`私聊对象「${dmName}」当前处于断电关闭状态，请先在右上角「⚡ 电源」将其开启。`);
      }
      targets = [conv.dmAgentId];
    } else {
      // Every AI switched ON in the top-right Power panel participates in group chat by default,
      // except members explicitly muted in this conversation (they silently listen and see full history once unmuted or @mentioned).
      const mutedSet = new Set(conv.mutedAgents ?? []);
      targets = online.filter((id) => !mutedSet.has(id));
      if (targets.length === 0 && online.length > 0) {
        throw new Error("当前在线成员均已在本话题禁言，可先在右侧「群成员」解除禁言，或直接 @点名 让指定成员发言");
      }
    }

    if (targets.length === 0) {
      throw new Error("当前没有已启动的在线 AI，请先点击右上角「⚡ 电源」启动豆包或 WorkBuddy");
    }

    const userMessage = this.db.insertMessage({
      conversationId,
      role: "user",
      content: text,
      quoteMessageId: input.quoteMessageId ?? null,
      isInterject: input.isInterject ?? false,
      sourceChannel: input.sourceChannel ?? "web",
    });
    this.events.publish({ type: "message.upsert", message: userMessage });

    // Auto-title untitled non-hall topics from first user message
    if (!conv.isHall && (conv.title === "新话题" || !conv.title.trim()) && text) {
      const autoTitle = text.replace(/@[\u4e00-\u9fa5A-Za-z0-9_-]+/g, "").trim().slice(0, 22) || "新话题";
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

    // Silently pre-condense large PPT/Word/PDF/Excel folders via domestic AI before hitting foreign web brains
    await this.prepareForeignBrainBriefIfNeeded(conv, targets, text);

    const recordedTurnFiles = new Set<string>();
    const promises = targets.map((agentId) => {
      const agent = this.powerGate.assertCallable(agentId);
      return this.executeAgentTurn({
        conversationId: conv.id,
        agentId,
        prompt: () => {
          const freshConv = this.db.getConversation(conv.id)!;
          return this.buildContextPrompt(freshConv, agentId, agent.capability, {
            latestUserText: text,
            excludeMessageId: userMessage.id,
            quoteMessageId: input.quoteMessageId,
            attachmentPaths,
            skillPrompt: input.skillPrompt,
          });
        },
        quoteMessageId: input.quoteMessageId,
        attachmentPaths,
        recordedTurnFiles,
      });
    });

    const done = Promise.all(promises);
    return { userMessage, targets, done };
  }

  /** Re-run a single assistant message's agent turn without disturbing any other AI in the room. */
  retryMessage(messageId: string, modelOverride?: string): { done: Promise<Message> } {
    const oldMsg = this.db.getMessage(messageId);
    if (!oldMsg || oldMsg.role !== "assistant" || !oldMsg.agentId) {
      throw new Error("只能重试 AI 回复消息");
    }
    const conv = this.db.getConversation(oldMsg.conversationId);
    if (!conv) throw new Error("会话不存在");
    const agent = this.powerGate.assertCallable(oldMsg.agentId);

    // Find the nearest preceding user message so the retried turn answers it accurately
    const all = this.db.listMessages(conv.id);
    const idx = all.findIndex((m) => m.id === oldMsg.id);
    const prevUser = [...all.slice(0, idx >= 0 ? idx : all.length)].reverse().find((m) => m.role === "user");
    const capability = oldMsg.capability ?? agent.capability;
    // Clear stale session cursor when explicitly retrying with a fresh run or different model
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

  /** One-click handoff: pass a Brain/discussion message straight to a Worker AI (Doubao/WorkBuddy) to execute. */
  handoffMessageToWorker(messageId: string, targetAgentId: AgentId): { done: Promise<Message> } {
    const sourceMsg = this.db.getMessage(messageId);
    if (!sourceMsg) throw new Error("原消息不存在");
    const conv = this.db.getConversation(sourceMsg.conversationId);
    if (!conv) throw new Error("会话不存在");
    this.powerGate.assertCallable(targetAgentId);

    const srcName = sourceMsg.role === "user" ? "我" : sourceMsg.agentId ? this.agentDisplayName(sourceMsg.agentId) : "系统";
    const userNote = this.db.insertMessage({
      conversationId: conv.id,
      role: "user",
      content: `请「${this.agentDisplayName(targetAgentId)}」采纳 ${srcName} 的上述方案并直接推进落地执行。`,
      quoteMessageId: sourceMsg.id,
      sourceChannel: "web",
    });
    this.events.publish({ type: "message.upsert", message: userNote });

    const done = this.executeAgentTurn({
      conversationId: conv.id,
      agentId: targetAgentId,
      prompt: () => {
        const freshConv = this.db.getConversation(conv.id)!;
        return this.buildContextPrompt(freshConv, targetAgentId, "work_chat", {
          quoteMessageId: sourceMsg.id,
          extraInstruction: `用户已决定采纳上述「${srcName}」提出的方案/思路，请你立即在工作目录（${freshConv.workDir}）落地执行，并在聊天里简洁汇报做了什么与核心结果。`,
        });
      },
      capabilityOverride: "work_chat",
      quoteMessageId: sourceMsg.id,
    });
    return { done };
  }

  ensureDmConversation(agentId: AgentId): Conversation {
    const agent = this.powerGate.getAgent(agentId);
    const cfg = this.powerGate.getConfig();
    const conv = this.db.ensureDmConversation(agentId, agent.name, cfg.defaultWorkDir);
    this.events.publish({ type: "conversation.upsert", conversation: conv });
    return conv;
  }

  listBusyAgents(conversationId?: string): AgentId[] {
    const set = new Set<AgentId>();
    for (const run of this.activeRuns.values()) {
      if (conversationId && run.conversationId !== conversationId) continue;
      set.add(run.agentId);
    }
    return [...set];
  }

  triggerPeerReview(conversationId: string, anchorMessageId?: string): { done: Promise<Message[]> } {
    const conv = this.db.getConversation(conversationId);
    if (!conv) throw new Error("会话不存在");
    const mutedSet = new Set(conv.mutedAgents ?? []);
    const online = this.powerGate.onlineAgentIds().filter((id) => !mutedSet.has(id));
    if (online.length === 0) {
      throw new Error("当前没有未禁言的在线 AI，请先解除禁言或在右上角电源中启动至少一位成员");
    }
    const msgs = this.db.listMessages(conversationId);
    const anchor = anchorMessageId
      ? msgs.find((m) => m.id === anchorMessageId)
      : [...msgs].reverse().find((m) => m.role === "assistant" && m.status === "done");
    if (!anchor) throw new Error("当前还没有可供互评的回复");

    const reviewers = online.filter((id) => id !== anchor.agentId);
    const picked = reviewers.length > 0 ? reviewers : [online[0]];

    const runs = picked.map((agentId) => {
      const prompt = this.buildContextPrompt(conv, agentId, "chat_only", {
        quoteMessageId: anchor.id,
        extraInstruction: "请针对上面被引用的回复进行一轮专业互评：指出亮点、潜在坑点或补充建议（纯讨论，不修改本地文件）。",
      });
      return this.executeAgentTurn({
        conversationId,
        agentId,
        prompt,
        capabilityOverride: "chat_only",
        quoteMessageId: anchor.id,
      });
    });
    return { done: Promise.all(runs) };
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

  splitHallToTopic(fromMessageId?: string, title?: string): Conversation {
    const hall = this.db.getConversation(HALL_ID);
    if (!hall) throw new Error("日常协作大厅不存在");
    const allMsgs = this.db.listMessages(HALL_ID);
    if (allMsgs.length === 0) throw new Error("大厅里还没有可拆分的消息");

    let startIdx = 0;
    if (fromMessageId) {
      const found = allMsgs.findIndex((m) => m.id === fromMessageId);
      if (found >= 0) startIdx = found;
    } else {
      const lastArchive = this.db.getLatestHallArchive();
      if (lastArchive) {
        const boundaryIdx = allMsgs.findIndex((m) => m.id === lastArchive.boundaryMessageId);
        if (boundaryIdx >= 0 && boundaryIdx + 1 < allMsgs.length) {
          startIdx = boundaryIdx + 1;
        }
      }
    }

    const slice = allMsgs.slice(startIdx);
    if (slice.length === 0) throw new Error("当前阶段没有新消息可拆分");

    const derivedTitle =
      title?.trim() ||
      slice.find((m) => m.role === "user")?.content.slice(0, 22) ||
      `归档话题 ${new Date().toLocaleDateString("zh-CN")}`;

    const topic = this.db.createConversation({
      title: derivedTitle,
      workDir: hall.workDir,
      activeAgents: hall.activeAgents,
      parentConversationId: HALL_ID,
    });

    const msgIdMap = new Map<string, string>();
    for (const m of slice) {
      const copied = this.db.insertMessage({
        conversationId: topic.id,
        role: m.role,
        agentId: m.agentId,
        model: m.model,
        effort: m.effort,
        capability: m.capability,
        status: m.status,
        content: m.content,
        thinking: m.thinking,
        isInterject: m.isInterject,
        usage: m.usage,
        steps: m.steps,
        errorText: m.errorText,
        durationMs: m.durationMs,
        moderatorMeta: m.moderatorMeta,
        sourceChannel: m.sourceChannel,
        createdAt: m.createdAt,
      });
      msgIdMap.set(m.id, copied.id);
    }

    // Copy associated artifacts (physically copy upload files into uploads/<topic.id> so content endpoint allows access!)
    const hallArts = this.db.listArtifacts(HALL_ID);
    const topicUploadDir = path.join(this.uploadsRoot, topic.id);
    for (const art of hallArts) {
      if (art.messageId && msgIdMap.has(art.messageId)) {
        let nextPath = art.path;
        if (art.kind === "upload" && fs.existsSync(art.path)) {
          try {
            fs.mkdirSync(topicUploadDir, { recursive: true });
            const copiedPath = path.join(topicUploadDir, path.basename(art.path));
            if (path.resolve(copiedPath).toLowerCase() !== path.resolve(art.path).toLowerCase()) {
              fs.copyFileSync(art.path, copiedPath);
            }
            nextPath = copiedPath;
          } catch {
            // Keep original path as fallback if copy fails
          }
        }
        this.db.insertArtifact({
          conversationId: topic.id,
          messageId: msgIdMap.get(art.messageId)!,
          path: nextPath,
          name: art.name,
          mime: art.mime,
          size: art.size,
          kind: art.kind,
        });
      }
    }

    // Copy hall conversation-scoped memories
    for (const mem of this.db.listMemories(HALL_ID)) {
      if (mem.scope === "conversation") {
        this.db.insertMemory({ scope: "conversation", conversationId: topic.id, content: mem.content });
      }
    }

    const lastMsg = slice[slice.length - 1];
    this.db.insertHallArchive(lastMsg.id, topic.id, topic.title);

    const sysDivider = this.db.insertMessage({
      conversationId: HALL_ID,
      role: "system",
      content: `已将以上 ${slice.length} 条消息抽离至独立话题「${topic.title}」`,
    });
    this.events.publish({ type: "message.upsert", message: sysDivider });
    this.events.publish({ type: "conversation.upsert", conversation: topic });
    return topic;
  }

  branchFromConversation(sourceConversationId: string, anchorMessageId?: string, title?: string): Conversation {
    const source = this.db.getConversation(sourceConversationId);
    if (!source) throw new Error("源话题不存在");

    const sourceMsgs = this.db.listMessages(source.id).filter((m) => m.role !== "system");
    let relevant = sourceMsgs;
    if (anchorMessageId) {
      const idx = sourceMsgs.findIndex((m) => m.id === anchorMessageId);
      if (idx >= 0) relevant = sourceMsgs.slice(0, idx + 1);
    }

    const tailSnippet = relevant
      .slice(-4)
      .map((m) => {
        const who = m.role === "user" ? "用户" : m.agentId ? this.agentDisplayName(m.agentId) : "AI";
        return `${who}：${m.content.replace(/\s+/g, " ").slice(0, 90)}`;
      })
      .join("\n");

    const branchSummary = `继承自「${source.title}」的记忆与前情：\n${tailSnippet || "（原话题暂无消息）"}`;
    const branchTitle = title?.trim() || `${source.title} · 新枝`;

    const branch = this.db.createConversation({
      title: branchTitle,
      workDir: source.workDir,
      activeAgents: source.activeAgents,
      parentConversationId: source.id,
      branchSummary,
    });

    // Inherit conversation-scoped memories from source
    for (const mem of this.db.listMemories(source.id)) {
      if (mem.scope === "conversation") {
        this.db.insertMemory({ scope: "conversation", conversationId: branch.id, content: mem.content });
      }
    }

    this.events.publish({ type: "conversation.upsert", conversation: branch });
    return branch;
  }
}
