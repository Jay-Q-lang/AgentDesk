import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ChatEngine } from "./chatEngine.ts";
import { HubDb } from "./db.ts";
import { verifyDeliverable } from "./deliverableTools.ts";
import { EventBus } from "./events.ts";
import type { ModeratorEngine } from "./moderator.ts";
import { PowerGate } from "./powerGate.ts";
import type { ProjectMemoryStore } from "./projectMemory.ts";
import { createWorktree, getWorktreeDiff, inspectGitRepo, runShellCommand } from "./worktree.ts";
import type {
  AgentCapability,
  AgentId,
  AgentRolePreset,
  OrchestrationRun,
  OrchestrationSubtask,
  OrchestrationVerdict,
} from "./types.ts";

const PLAN_JSON_RE = /```plan-json\s*([\s\S]*?)```/i;
const VERDICT_JSON_RE = /```verdict-json\s*([\s\S]*?)```/i;

export interface RawSubtaskPlan {
  agentId: AgentId;
  role: AgentRolePreset;
  capability: AgentCapability;
  title: string;
  instructions: string;
  ownedPaths: string[];
}

export interface ParsedCaptainPlan {
  intent: "work" | "discuss";
  reason?: string;
  focus?: string;
  speakers?: AgentId[];
  stances?: Partial<Record<AgentId, string>>;
  subtasks: RawSubtaskPlan[];
}

const DISCUSS_HINT_RE = /辩论|讨论|聊聊|怎么看|探讨|正方|反方|对比|利弊|头脑风暴|吵一架|杠一杠|观点|看法/i;
const WORK_HINT_RE = /写个|改一下|创建文件|生成脚本|写代码|实现.*组件|修改.*文件|重构|修\s*bug|排查.*日志|生成文档/i;

export function looksLikeDiscussion(goal: string): boolean {
  return DISCUSS_HINT_RE.test(goal) && !WORK_HINT_RE.test(goal);
}

export function parsePlanJson(raw: string): ParsedCaptainPlan | null {
  const m = PLAN_JSON_RE.exec(raw);
  if (!m) return null;
  try {
    const obj = JSON.parse(m[1].trim()) as {
      intent?: unknown;
      reason?: unknown;
      focus?: unknown;
      speakers?: unknown;
      stances?: unknown;
      subtasks?: unknown;
    };
    const intent: "work" | "discuss" = obj.intent === "discuss" ? "discuss" : "work";
    const reason = typeof obj.reason === "string" && obj.reason.trim() ? obj.reason.trim() : undefined;
    const focus = typeof obj.focus === "string" && obj.focus.trim() ? obj.focus.trim() : undefined;
    const speakers = Array.isArray(obj.speakers)
      ? obj.speakers.filter((s): s is AgentId => typeof s === "string" && s.trim().length > 0)
      : undefined;
    let stances: Partial<Record<AgentId, string>> | undefined;
    if (obj.stances && typeof obj.stances === "object" && !Array.isArray(obj.stances)) {
      const map: Partial<Record<AgentId, string>> = {};
      for (const [k, v] of Object.entries(obj.stances as Record<string, unknown>)) {
        if (typeof v === "string" && v.trim()) {
          map[k as AgentId] = v.trim();
        }
      }
      if (Object.keys(map).length > 0) stances = map;
    }

    const subtasks: RawSubtaskPlan[] = [];
    if (Array.isArray(obj.subtasks)) {
      for (const item of obj.subtasks) {
        if (!item || typeof item !== "object") continue;
        const r = item as Record<string, unknown>;
        if (typeof r.agentId !== "string" || !r.agentId) continue;
        const role: AgentRolePreset =
          r.role === "critic" ? "critic" : r.role === "thinker" ? "thinker" : "executor";
        const capability: AgentCapability = r.capability === "work_chat" ? "work_chat" : "chat_only";
        const title = typeof r.title === "string" && r.title.trim() ? r.title.trim() : "子任务";
        const instructions = typeof r.instructions === "string" && r.instructions.trim() ? r.instructions.trim() : title;
        const ownedPaths = Array.isArray(r.ownedPaths)
          ? r.ownedPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => p.trim())
          : [];
        subtasks.push({
          agentId: r.agentId as AgentId,
          role,
          capability,
          title,
          instructions,
          ownedPaths,
        });
      }
    }

    if (intent === "discuss") {
      return { intent: "discuss", reason, focus, speakers, stances, subtasks };
    }
    return subtasks.length > 0 ? { intent: "work", reason, focus, speakers, stances, subtasks } : null;
  } catch {
    return null;
  }
}

export function parseVerdictJson(raw: string): OrchestrationVerdict | null {
  const m = VERDICT_JSON_RE.exec(raw);
  if (!m) return null;
  try {
    const obj = JSON.parse(m[1].trim()) as {
      summary?: unknown;
      lockedItems?: unknown;
      reworkItems?: unknown;
      nextSuggestions?: unknown;
    };
    const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
    const lockedItems = Array.isArray(obj.lockedItems)
      ? obj.lockedItems.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : [];
    const reworkItems = Array.isArray(obj.reworkItems)
      ? obj.reworkItems
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
          .map((x) => ({
            subtaskId: typeof x.subtaskId === "string" ? x.subtaskId : undefined,
            agentId: typeof x.agentId === "string" ? (x.agentId as AgentId) : undefined,
            reason: typeof x.reason === "string" ? x.reason : "需调整",
          }))
      : [];
    const nextSuggestions = Array.isArray(obj.nextSuggestions)
      ? obj.nextSuggestions
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
          .map((x) => ({
            label: typeof x.label === "string" ? x.label.trim() : "",
            prompt: typeof x.prompt === "string" ? x.prompt.trim() : "",
          }))
          .filter((x) => x.label.length > 0 && x.prompt.length > 0)
          .slice(0, 4)
      : undefined;
    return { summary, lockedItems, reworkItems, nextSuggestions: nextSuggestions?.length ? nextSuggestions : undefined };
  } catch {
    return null;
  }
}

function matchesOwnedPath(filePath: string, ownedPaths: string[], workDir: string): boolean {
  if (ownedPaths.length === 0) return false;
  const rel = path.relative(workDir, filePath).replace(/\\/g, "/").toLowerCase();
  const base = path.basename(filePath).toLowerCase();
  return ownedPaths.some((p) => {
    const norm = p.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
    return rel === norm || rel.startsWith(`${norm}/`) || base === norm;
  });
}

export interface LeadOrchestratorDeps {
  db: HubDb;
  powerGate: PowerGate;
  events: EventBus;
  chatEngine: ChatEngine;
  moderator?: ModeratorEngine;
  projectMemory?: ProjectMemoryStore;
}

export interface StartOrchestrationInput {
  facilitatorId: AgentId;
  facilitatorModel?: string;
  facilitatorEffort?: string;
  goal: string;
  requireApproval?: boolean;
  participants?: AgentId[];
  attachmentIds?: string[];
  sourceChannel?: "web" | "mobile";
}

export class LeadOrchestrator {
  private readonly db: HubDb;
  private readonly powerGate: PowerGate;
  private readonly events: EventBus;
  private readonly chatEngine: ChatEngine;
  private readonly moderator?: ModeratorEngine;
  private readonly projectMemory?: ProjectMemoryStore;
  private readonly stoppedIds = new Set<string>();
  private readonly captainOverrides = new Map<string, { model?: string; effort?: string; attachmentPaths?: string[] }>();

  constructor(deps: LeadOrchestratorDeps) {
    this.db = deps.db;
    this.powerGate = deps.powerGate;
    this.events = deps.events;
    this.chatEngine = deps.chatEngine;
    this.moderator = deps.moderator;
    this.projectMemory = deps.projectMemory;
  }

  private emit(run: OrchestrationRun): OrchestrationRun {
    this.events.publish({ type: "orchestration.upsert", orchestration: run });
    return run;
  }

  stop(orchId: string): OrchestrationRun | null {
    const cur = this.db.getOrchestration(orchId);
    if (!cur) return null;
    this.stoppedIds.add(orchId);
    for (const st of cur.subtasks) {
      if (st.messageId && st.status === "running") {
        this.chatEngine.stopMessage(st.messageId);
      }
    }
    const updated = this.db.updateOrchestration(orchId, {
      phase: "stopped",
      subtasks: cur.subtasks.map((st) => (st.status === "running" || st.status === "pending" ? { ...st, status: "stopped" } : st)),
    });
    this.captainOverrides.delete(orchId);
    return updated ? this.emit(updated) : null;
  }

  stopByConversation(conversationId: string): void {
    for (const run of this.db.listOrchestrations(conversationId)) {
      if (run.phase === "decomposing" || run.phase === "awaiting_approval" || run.phase === "executing" || run.phase === "reviewing") {
        this.stop(run.id);
      }
      this.captainOverrides.delete(run.id);
      this.stoppedIds.delete(run.id);
    }
  }

  async start(conversationId: string, input: StartOrchestrationInput): Promise<OrchestrationRun> {
    const conv = this.db.getConversation(conversationId);
    if (!conv) throw new Error("会话不存在");

    const goal = input.goal.trim();
    const attachIds = Array.isArray(input.attachmentIds) ? input.attachmentIds.filter(Boolean) : [];
    if (!goal && attachIds.length === 0) throw new Error("请输入需要主理人分工协作的需求");
    const effectiveGoal = goal || "请查看我附带的图片/资料并给出讨论或处理方案";

    this.powerGate.assertCallable(input.facilitatorId);
    const online = this.powerGate.onlineAgentIds();
    const mutedSet = new Set(conv.mutedAgents ?? []);
    const participants = (input.participants?.length ? input.participants : online).filter(
      (id) => online.includes(id) && !mutedSet.has(id)
    );
    if (participants.length === 0) {
      throw new Error("当前没有未禁言的在线 AI，请先解除禁言或在电源总闸启动成员");
    }

    // Record user's macro request in chat stream
    const userMsg = this.db.insertMessage({
      conversationId,
      role: "user",
      content: goal || "（发送了图片/资料附件）",
      sourceChannel: input.sourceChannel ?? "web",
    });
    this.events.publish({ type: "message.upsert", message: userMsg });

    const attached =
      attachIds.length > 0 ? this.db.attachArtifactsToMessage(attachIds, conversationId, userMsg.id) : [];
    for (const art of attached) {
      this.events.publish({ type: "artifact.created", artifact: art });
    }
    const attachmentPaths = attached.map((a) => a.path);

    if (!conv.isHall && (conv.title === "新话题" || !conv.title.trim())) {
      const renamed = this.db.updateConversation(conv.id, { title: effectiveGoal.slice(0, 22) });
      if (renamed) this.events.publish({ type: "conversation.upsert", conversation: renamed });
    }

    const facilitatorModel = input.facilitatorModel?.trim() || undefined;
    const facilitatorEffort = input.facilitatorEffort?.trim() || undefined;

    await this.chatEngine.prepareForeignBrainBriefIfNeeded(
      conv,
      [input.facilitatorId, ...participants],
      effectiveGoal
    );

    let run = this.db.insertOrchestration({
      conversationId,
      round: 1,
      phase: "decomposing",
      intent: "work",
      facilitatorId: input.facilitatorId,
      facilitatorModel: facilitatorModel ?? this.powerGate.getAgent(input.facilitatorId).model ?? null,
      goal: effectiveGoal,
      requireApproval: Boolean(input.requireApproval),
      subtasks: [],
    });
    this.captainOverrides.set(run.id, { model: facilitatorModel, effort: facilitatorEffort, attachmentPaths });
    this.emit(run);

    // Phase 1: Smart Captain judges intent ("work" vs "discuss") automatically!
    const rosterDesc = participants
      .map((id) => {
        const a = this.powerGate.getAgent(id);
        return `- ${id}（名称：${a.name}，成员模型：${a.model || "默认"}，默认角色：${a.defaultRole ?? "executor"}，默认能力：${a.capability}）`;
      })
      .join("\n");

    const sharedMem = this.projectMemory?.read(conv.workDir)?.trim() || "";
    const planPrompt = this.chatEngine.buildContextPrompt(conv, input.facilitatorId, "chat_only", {
      excludeMessageId: userMsg.id,
      attachmentPaths: attachmentPaths.length > 0 ? attachmentPaths : undefined,
      extraInstruction: [
        `你是本群的「智能主理人（Captain）」。你的职责是先判断用户意图，再用 1~2 句简短自然的话开场/定调（千万别自己写长文把辩论或任务直接做了！）。`,
        `当前在线成员（注意：你可以同时担任主理人，也把同名成员列入分工或辩手名单）：`,
        rosterDesc,
        sharedMem ? `【项目共享记忆（来自历史 Bot 与团队经验）】\n${sharedMem.slice(-2000)}` : "",
        `用户输入：${effectiveGoal}`,
        `智能意图判断规则：`,
        `A. 如果用户在探讨方案、辩论、头脑风暴、对比利弊、聊观点，不需要写代码改文件 → 必须判定 intent="discuss"（自动进入纯 Chat 多轮来回交锋）。默认把所有未禁言的在线成员（包括你自己同名成员）都放进 speakers 一起参与发言，如果用户指定了立场（如正方/反方），填进 stances！`,
        `B. 如果用户明确要求写代码、改文件、生成脚本/文档/实验报告、代码审计等干活任务 → 判定 intent="work"。`,
        `【省额度与高准确度分工铁律】干活型任务默认只派 1 位最合适的国内干将（doubao 或 workbuddy，capability="work_chat"）一气呵成完成实操（读文档 → 跑脚本/实验 → 采集真实截图 → 编译成品），严禁让两位干将重复干同一份活浪费额度！只有在确实存在多个完全独立、互不重叠的模块时才拆多路并发（并在 ownedPaths 划清文件边界）；其余成员或国外大脑可按需设为 role="critic", capability="chat_only" 做独立挑刺复核。`,
        `回复末尾必须附带严格 JSON 代码块（二选一）：`,
        `讨论/辩论型：\n\`\`\`plan-json\n{"intent":"discuss","reason":"一句话原因","focus":"首轮交锋焦点","speakers":["doubao","workbuddy"],"stances":{"doubao":"正方（如适用）","workbuddy":"反方（如适用）"}}\n\`\`\``,
        `干活型：\n\`\`\`plan-json\n{"intent":"work","reason":"一句话分工思路","subtasks":[{"agentId":"doubao","role":"executor","capability":"work_chat","title":"简短任务名","instructions":"给该成员的清晰指令","ownedPaths":["示例.ts"]}]}\n\`\`\``,
      ].join("\n"),
    });

    let rawPlan = "";
    const planMsg = await this.chatEngine.executeAgentTurn({
      conversationId,
      agentId: input.facilitatorId,
      prompt: planPrompt,
      capabilityOverride: "chat_only",
      modelOverride: facilitatorModel,
      effortOverride: facilitatorEffort,
      attachmentPaths: attachmentPaths.length > 0 ? attachmentPaths : undefined,
      moderatorMeta: { round: 1, part: "open" },
      displayTransform: (raw) => {
        rawPlan = raw;
        return raw.replace(PLAN_JSON_RE, "").trim() || "主理人已完成意图研判。";
      },
    });

    if (this.stoppedIds.has(run.id)) return this.db.getOrchestration(run.id)!;

    // Never silently fall back to fake work subtasks if Captain itself errored!
    if (planMsg.status === "error") {
      const failed = this.db.updateOrchestration(run.id, {
        phase: "error",
        errorText: planMsg.errorText || "主理人启动失败，请重试或切换主理人模型",
      })!;
      return this.emit(failed);
    }

    const parsed = parsePlanJson(rawPlan || planMsg.content);

    // Smart auto-route to pure-Chat multi-round autonomous discussion!
    if ((parsed?.intent === "discuss" || (!parsed && looksLikeDiscussion(effectiveGoal))) && this.moderator) {
      const discussSummary = parsed?.reason || "主理人判定为探讨/辩论议题，已自动切入纯 Chat 多轮交锋（聊透自动收口，随时可插话）";
      run = this.db.updateOrchestration(run.id, {
        intent: "discuss",
        phase: "concluded",
        subtasks: [],
        verdict: {
          summary: discussSummary,
          lockedItems: [],
          reworkItems: [],
        },
      })!;
      this.emit(run);

      const discussParticipants =
        parsed?.speakers && parsed.speakers.filter((id) => participants.includes(id)).length > 0
          ? parsed.speakers.filter((id) => participants.includes(id))
          : participants;

      await this.moderator.start(conversationId, {
        enabled: true,
        facilitator: input.facilitatorId,
        facilitatorModel,
        facilitatorEffort,
        participants: discussParticipants,
        maxRounds: 12, // Silent internal safety ceiling — never exposed to user UI
        allowWrite: false,
        goal: parsed?.focus ? `${effectiveGoal}（聚焦：${parsed.focus}）` : effectiveGoal,
        stances: parsed?.stances,
        initialSpeakers: discussParticipants,
        initialFocus: parsed?.focus,
        attachmentPaths: attachmentPaths.length > 0 ? attachmentPaths : undefined,
      });
      return run;
    }

    const validRaw = (parsed?.subtasks ?? []).filter((st) => participants.includes(st.agentId));

    // Graceful fallback if captain omitted JSON
    const subtasks: OrchestrationSubtask[] =
      validRaw.length > 0
        ? validRaw.map((st) => ({
            id: crypto.randomUUID(),
            agentId: st.agentId,
            role: st.role,
            capability: st.capability,
            title: st.title,
            instructions: st.instructions,
            ownedPaths: st.ownedPaths,
            status: "pending",
            artifactIds: [],
            conflictPaths: [],
          }))
        : (() => {
            let assignedPrimaryExecutor = false;
            return participants.map((id) => {
              const a = this.powerGate.getAgent(id);
              const canExecute = a.capability === "work_chat" && !assignedPrimaryExecutor;
              if (canExecute) assignedPrimaryExecutor = true;
              const isCritic = !canExecute;
              return {
                id: crypto.randomUUID(),
                agentId: id,
                role: isCritic ? ("critic" as const) : ("executor" as const),
                capability: isCritic ? ("chat_only" as const) : a.capability,
                title: isCritic ? "交叉复核与盲点检查" : "核心方案实现",
                instructions: isCritic
                  ? `请以复核官（Critic）身份审查需求「${goal}」的风险、边界条件与改进建议。`
                  : `请完成用户需求：${goal}`,
                ownedPaths: [],
                status: "pending" as const,
                artifactIds: [],
                conflictPaths: [],
              };
            });
          })();

    run = this.db.updateOrchestration(run.id, {
      phase: input.requireApproval ? "awaiting_approval" : "executing",
      subtasks,
    })!;
    this.emit(run);

    if (input.requireApproval) {
      return run;
    }

    return this.executeAndReview(run.id);
  }

  async approve(orchId: string): Promise<OrchestrationRun> {
    const cur = this.db.getOrchestration(orchId);
    if (!cur) throw new Error("分工编排任务不存在");
    if (cur.phase !== "awaiting_approval") return cur;
    return this.executeAndReview(orchId);
  }

  async reworkSubtask(orchId: string, subtaskId: string, extraNote?: string): Promise<OrchestrationRun> {
    const cur = this.db.getOrchestration(orchId);
    if (!cur) throw new Error("分工编排任务不存在");
    const target = cur.subtasks.find((s) => s.id === subtaskId);
    if (!target) throw new Error("子任务不存在");
    this.stoppedIds.delete(orchId);

    const updatedSubtasks = cur.subtasks.map((s) =>
      s.id === subtaskId
        ? {
            ...s,
            status: "pending" as const,
            instructions: extraNote?.trim() ? `${s.instructions}\n【返工补充要求】${extraNote.trim()}` : s.instructions,
            locked: false,
          }
        : { ...s, locked: true }
    );
    const updated = this.db.updateOrchestration(orchId, {
      round: cur.round + 1,
      phase: "executing",
      subtasks: updatedSubtasks,
    })!;
    this.emit(updated);

    return this.executeAndReview(orchId, new Set([subtaskId]));
  }

  private async executeAndReview(orchId: string, onlySubtaskIds?: Set<string>): Promise<OrchestrationRun> {
    let run = this.db.getOrchestration(orchId);
    if (!run) throw new Error("编排记录不存在");
    const conv = this.db.getConversation(run.conversationId);
    if (!conv) throw new Error("会话不存在");

    run = this.db.updateOrchestration(orchId, { phase: "executing" })!;
    this.emit(run);

    const recordedTurnFiles = new Set<string>();
    const toRun = run.subtasks.filter((st) => (!onlySubtaskIds ? st.status !== "done" || !st.locked : onlySubtaskIds.has(st.id)));

    // Auto-detect Git repo: if initialized with commits, isolate every work_chat worker in its own Git Worktree!
    const gitInfo = await inspectGitRepo(conv.workDir).catch(() => null);
    const canIsolateWorktree = Boolean(gitInfo?.isGitRepo && gitInfo.hasCommits && gitInfo.repoRoot);
    const preLinkedProj =
      (conv.projectId ? this.db.getProject(conv.projectId) : null) ?? this.db.findProjectByWorkDir(conv.workDir);
    const preVerifyCmd = preLinkedProj?.verifyCommand?.trim() || "";

    // Build other agents' ownedPaths so each worker knows what NOT to touch
    const otherOwnedBySubtask = (selfId: string): string[] =>
      run!.subtasks.filter((s) => s.id !== selfId).flatMap((s) => s.ownedPaths);

    // Phase 2: Execute primary/executor subtasks concurrently FIRST, then any critic subtasks so Critics see real deliveries!
    const updateSubtask = (subtaskId: string, patch: Partial<OrchestrationSubtask>) => {
      const latest = this.db.getOrchestration(orchId);
      if (!latest) return;
      const nextList = latest.subtasks.map((s) => (s.id === subtaskId ? { ...s, ...patch } : s));
      const next = this.db.updateOrchestration(orchId, { subtasks: nextList })!;
      this.emit(next);
    };

    const runSubtask = async (st: OrchestrationSubtask) => {
        if (this.stoppedIds.has(orchId)) return;

        let workDirOverride: string | undefined;
        let activeWorktreeId = st.worktreeId ?? null;
        let activeWorktreeBranch = st.worktreeBranch ?? null;

        if (canIsolateWorktree && st.capability === "work_chat" && gitInfo?.repoRoot) {
          const existingWt = activeWorktreeId ? this.db.getWorktree(activeWorktreeId) : null;
          if (existingWt && existingWt.status === "active" && fs.existsSync(existingWt.worktreePath)) {
            workDirOverride = existingWt.worktreePath;
            activeWorktreeBranch = existingWt.branch;
          } else {
            try {
              const created = await createWorktree({
                repoDir: gitInfo.repoRoot,
                agentId: st.agentId,
                title: st.title,
              });
              const wtRec = this.db.insertWorktree({
                id: created.id,
                conversationId: conv.id,
                agentId: st.agentId,
                title: st.title,
                repoDir: created.repoDir,
                worktreePath: created.worktreePath,
                branch: created.branch,
                baseBranch: created.baseBranch,
              });
              this.events.publish({ type: "worktree.upsert", worktree: wtRec });
              workDirOverride = wtRec.worktreePath;
              activeWorktreeId = wtRec.id;
              activeWorktreeBranch = wtRec.branch;
            } catch {
              // Fall back gracefully to shared workDir if worktree creation fails
            }
          }
        }

        updateSubtask(st.id, {
          status: "running",
          conflictPaths: [],
          worktreeId: activeWorktreeId,
          worktreeBranch: activeWorktreeBranch,
        });

        const forbiddenOthers = otherOwnedBySubtask(st.id);
        const boundaryNote = [
          `【主理人派发子任务】${st.title}`,
          `【你的角色】${st.role === "critic" ? "复核挑刺官 (Critic)" : st.role === "thinker" ? "方案智囊" : "执行干将"}`,
          `【具体要求】${st.instructions}`,
          workDirOverride ? `【独立 Git 沙箱分支】${activeWorktreeBranch}（工作目录已自动隔离，放心修改并自测，不会污染主干）` : "",
          st.capability === "work_chat" && preVerifyCmd
            ? `【项目自动验证门禁】完成后系统将在你的工作目录自动执行 \`${preVerifyCmd}\` 实测验收，请确保你的代码能直接通过该验证。`
            : "",
          st.capability === "chat_only"
            ? "【纯 Chat 只读提示】你当前处于纯 Chat 模式（本地文件读写与终端工具均已关闭，切勿输出工具调用或伪造命令），请直接根据群聊上下文与已解析文档给出简练中文专业建议或复核意见。"
            : "",
          st.ownedPaths.length > 0 ? `【允许你负责修改的文件范围】${st.ownedPaths.join(", ")}` : "",
          forbiddenOthers.length > 0 ? `【禁止修改以下由其他成员负责的文件】${forbiddenOthers.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("\n");

        const capMeta = this.captainOverrides.get(orchId);
        const orchAttach = capMeta?.attachmentPaths?.length ? capMeta.attachmentPaths : undefined;
        const prompt = this.chatEngine.buildContextPrompt(conv, st.agentId, st.capability, {
          attachmentPaths: orchAttach,
          extraInstruction: boundaryNote,
        });

        try {
          const msg = await this.chatEngine.executeAgentTurn({
            conversationId: conv.id,
            agentId: st.agentId,
            prompt,
            capabilityOverride: st.capability,
            workDirOverride,
            attachmentPaths: orchAttach,
            recordedTurnFiles,
          });

          const arts = this.db.listArtifacts(conv.id).filter((a) => a.messageId === msg.id);
          // Out-of-bounds conflict detection against other subtasks' ownedPaths
          const conflictPaths: string[] = [];
          const checkRoot = workDirOverride || conv.workDir;
          for (const art of arts) {
            if (forbiddenOthers.length > 0 && matchesOwnedPath(art.path, forbiddenOthers, checkRoot)) {
              conflictPaths.push(art.name);
            }
          }

          const summary = msg.content.replace(/\s+/g, " ").trim().slice(0, 180);
          updateSubtask(st.id, {
            status: msg.status === "error" ? "error" : msg.status === "stopped" ? "stopped" : "done",
            messageId: msg.id,
            summary,
            artifactIds: arts.map((a) => a.id),
            conflictPaths,
            durationMs: msg.durationMs ?? null,
          });
        } catch (err) {
          updateSubtask(st.id, {
            status: "error",
            summary: err instanceof Error ? err.message : String(err),
          });
        }
      };

    await Promise.all(toRun.map(runSubtask));

    if (this.stoppedIds.has(orchId)) return this.db.getOrchestration(orchId)!;

    // Phase 3: Captain / Brain reviews concurrent results + REAL git diffs + REAL Verify Gate tests!
    const reviewingRun = this.db.updateOrchestration(orchId, { phase: "reviewing" });
    if (!reviewingRun || this.stoppedIds.has(orchId)) return run;
    run = reviewingRun;
    this.emit(run);

    const linkedProj =
      (conv.projectId ? this.db.getProject(conv.projectId) : null) ?? this.db.findProjectByWorkDir(conv.workDir);
    const verifyCmd = linkedProj?.verifyCommand?.trim() || "";

    const deliverableHardFailures = new Map<string, string>();
    const verifyGateResults = new Map<
      string,
      { command: string; ok: boolean; exitCode: number | null; durationMs: number; output?: string }
    >();
    const reportLines = await Promise.all(
      run.subtasks.map(async (st) => {
        const name = this.powerGate.getAgent(st.agentId).name;
        const conflictNote = st.conflictPaths.length ? ` ⚠️越界冲突文件: ${st.conflictPaths.join(", ")}` : "";
        let diffBlock = "";
        let verifyBlock = "";
        let deliverableBlock = "";
        let checkRoot = conv.workDir;
        if (st.worktreeId) {
          const wt = this.db.getWorktree(st.worktreeId);
          if (wt && wt.status === "active" && fs.existsSync(wt.worktreePath)) {
            checkRoot = wt.worktreePath;
            try {
              const d = await getWorktreeDiff(wt.worktreePath, wt.baseBranch);
              if (!d.clean) {
                const fileList = d.files.map((f) => `${f.path}(+${f.additions}/-${f.deletions})`).join(", ");
                const excerpt = d.rawDiff.slice(0, 3500);
                diffBlock = `\n  [真实 Git 沙箱 Diff · 分支 ${wt.branch} · 改动: ${fileList}]\n\`\`\`diff\n${excerpt}${d.rawDiff.length > 3500 ? "\n... (diff 已截断)" : ""}\n\`\`\``;
              } else {
                diffBlock = `\n  [Git 沙箱 ${wt.branch} 当前无代码改动]`;
              }
            } catch {
              // ignore diff failure
            }
          }
        }

        if (verifyCmd && st.capability === "work_chat" && st.status === "done" && fs.existsSync(checkRoot)) {
          const vr = await runShellCommand(checkRoot, verifyCmd, 60_000);
          const outPreview = `${vr.stdout}\n${vr.stderr}`.trim().slice(-2000);
          verifyGateResults.set(st.id, {
            command: verifyCmd,
            ok: vr.ok,
            exitCode: vr.exitCode,
            durationMs: vr.durationMs,
            output: outPreview || undefined,
          });
          verifyBlock = `\n  [项目自动验证门禁 \`${verifyCmd}\` · 结果: ${vr.ok ? "✅ PASS (exit 0)" : `❌ FAIL (exit ${vr.exitCode})`} · ${vr.durationMs}ms]${outPreview ? `\n\`\`\`\n${outPreview}\n\`\`\`` : ""}`;
          if (!vr.ok) {
            deliverableHardFailures.set(
              st.id,
              `项目自动验证门禁 \`${verifyCmd}\` 未通过（exit ${vr.exitCode}）。报错摘要：\n${outPreview || "（无输出）"}\n请直接修复并确保重新运行 \`${verifyCmd}\` 返回 exit 0！`
            );
          }
        }

        // Automatic 0-quota Hard Deliverable Verification for newly produced .md / .docx deliverables
        if (st.capability === "work_chat" && st.artifactIds.length > 0) {
          const stArts = st.artifactIds
            .map((aid) => this.db.getArtifact(aid))
            .filter((a): a is NonNullable<typeof a> => Boolean(a));
          const mdArts = stArts.filter((a) => /\.md$/i.test(a.name) && fs.existsSync(a.path));
          const docxArts = stArts.filter((a) => /\.docx$/i.test(a.name) && fs.existsSync(a.path));
          if (mdArts.length > 0 || docxArts.length > 0) {
            const primaryMd = mdArts[0]?.path;
            const primaryDocx = docxArts[0]?.path;
            try {
              const dc = verifyDeliverable({
                markdownPath: primaryMd,
                markdown: primaryMd ? undefined : "",
                baseDir: primaryMd ? path.dirname(primaryMd) : checkRoot,
                docxPath: primaryDocx,
              });
              if (dc.ok) {
                deliverableBlock = `\n  [0 额度交付物真图与反占位符硬检 · ✅ PASS] 已校验 ${dc.verifiedImageCount}/${dc.imageCount} 张真实非白屏图片${dc.docxValid ? "，Word(.docx) 结构完整" : ""}，零违规占位符`;
              } else {
                const reasonText = [
                  ...dc.issues,
                  ...(dc.placeholderHits.length > 0
                    ? [`包含违规占位符：${dc.placeholderHits.join(", ")}`]
                    : []),
                ].join("；");
                deliverableBlock = `\n  [0 额度交付物真图与反占位符硬检 · ❌ FAIL] ${reasonText}`;
                const prevFail = deliverableHardFailures.get(st.id);
                const docFail = `交付物未通过本地真图与反占位符硬检（${reasonText}）。请使用 capture-cmd / capture-web 采集真实非空截图、删除所有占位符，并用 build-docx / verify-deliverable 重新编译校验通过！`;
                deliverableHardFailures.set(st.id, prevFail ? `${prevFail}；${docFail}` : docFail);
              }
            } catch {
              // ignore verification errors on non-report markdown files
            }
          }
        }

        return `- [${st.id}] ${name} (${st.title}) 状态:${st.status}${conflictNote}\n  摘要: ${st.summary ?? "无"}${verifyBlock}${deliverableBlock}${diffBlock}`;
      })
    );

    if (verifyGateResults.size > 0) {
      const withVerify = run.subtasks.map((s) =>
        verifyGateResults.has(s.id) ? { ...s, verifyGate: verifyGateResults.get(s.id)! } : s
      );
      const updatedWithVerify = this.db.updateOrchestration(orchId, { subtasks: withVerify });
      if (!updatedWithVerify) return run;
      run = updatedWithVerify;
      this.emit(run);
    }

    const MAX_AUTO_REWORK_ROUNDS = 8;
    const verdictPrompt = this.chatEngine.buildContextPrompt(conv, run.facilitatorId, "chat_only", {
      extraInstruction: [
        `你是主理人，本轮（第 ${run.round} 轮）并发子任务已全部交卷，请你做严格验收并明确区分「哪些已通过锁定不动」与「哪些必须定向返工」：`,
        `总目标：${run.goal}`,
        `成员交卷情况：\n${reportLines.join("\n")}`,
        `【自动闭环规则】只要你在 reworkItems 里列出了需要返工的项（且未达到第 ${MAX_AUTO_REWORK_ROUNDS} 轮上限），系统会自动把你的返工指令派给对应干将并再次复核，直到达标再交差！所以如果已经达标、无需再改，请把 reworkItems 留空 []。`,
        `【智能追问与快捷建议】请在 nextSuggestions 里站在用户角度揣测下一步意图，或针对可选方向给出 2~3 个可点击的快捷选项按钮（label 简短易懂，prompt 为点下后发给主理人的完整指令）。`,
        `请给出精炼清晰的总结，并在末尾附带 JSON：\n\`\`\`verdict-json\n{"summary":"一句话总验收结论","lockedItems":["已通过不用重改的项"],"reworkItems":[{"subtaskId":"如需返工填ID","agentId":"成员id","reason":"精准返工指令"}],"nextSuggestions":[{"label":"简短建议按钮","prompt":"点下后发给主理人的完整指令"}]}\n\`\`\``,
      ].join("\n\n"),
    });

    let rawVerdict = "";
    const capOverride = this.captainOverrides.get(orchId);
    const verdictMsg = await this.chatEngine.executeAgentTurn({
      conversationId: conv.id,
      agentId: run.facilitatorId,
      prompt: verdictPrompt,
      capabilityOverride: "chat_only",
      modelOverride: capOverride?.model ?? run.facilitatorModel ?? undefined,
      effortOverride: capOverride?.effort,
      moderatorMeta: { round: run.round, part: "conclude" },
      displayTransform: (raw) => {
        rawVerdict = raw;
        return raw.replace(VERDICT_JSON_RE, "").trim() || "本轮分工协作验收完成。";
      },
    });

    const parsedVerdict = parseVerdictJson(rawVerdict || verdictMsg.content) ?? {
      summary: verdictMsg.content.replace(/\s+/g, " ").slice(0, 140),
      lockedItems: run.subtasks.filter((s) => s.status === "done" && s.conflictPaths.length === 0).map((s) => s.title),
      reworkItems: run.subtasks
        .filter((s) => s.status !== "done" || s.conflictPaths.length > 0)
        .map((s) => ({
          subtaskId: s.id,
          agentId: s.agentId,
          reason: s.conflictPaths.length > 0 ? `存在越界冲突文件：${s.conflictPaths.join(", ")}` : "执行未完成，建议重做",
        })),
    };

    const reworkReasonsBySubtask = new Map<string, string>();
    for (const rw of parsedVerdict.reworkItems) {
      const matched =
        (rw.subtaskId ? run.subtasks.find((s) => s.id === rw.subtaskId) : undefined) ??
        (rw.agentId ? run.subtasks.find((s) => s.agentId === rw.agentId) : undefined);
      if (matched) {
        const prev = reworkReasonsBySubtask.get(matched.id);
        reworkReasonsBySubtask.set(matched.id, prev ? `${prev}；${rw.reason}` : rw.reason);
      }
    }

    for (const [subId, hardReason] of deliverableHardFailures.entries()) {
      const prev = reworkReasonsBySubtask.get(subId);
      if (!prev) {
        reworkReasonsBySubtask.set(subId, hardReason);
      } else if (!prev.includes("反占位符硬检") && !prev.includes("项目自动验证门禁")) {
        reworkReasonsBySubtask.set(subId, `${prev}；${hardReason}`);
      }
    }

    // Automatic closed-loop rework: don't stop halfway when Captain finds defects!
    if (
      reworkReasonsBySubtask.size > 0 &&
      run.round < MAX_AUTO_REWORK_ROUNDS &&
      !this.stoppedIds.has(orchId)
    ) {
      const nextRound = run.round + 1;
      const nextSubtasks = run.subtasks.map((s) => {
        const reason = reworkReasonsBySubtask.get(s.id);
        if (reason) {
          return {
            ...s,
            status: "pending" as const,
            locked: false,
            instructions: `${s.instructions}\n【主理人第 ${nextRound} 轮自动返工指令】${reason}`,
          };
        }
        return { ...s, locked: s.status === "done" && s.conflictPaths.length === 0 };
      });

      const looping = this.db.updateOrchestration(orchId, {
        round: nextRound,
        phase: "executing",
        subtasks: nextSubtasks,
        verdict: parsedVerdict,
      });
      if (!looping) return run;
      this.emit(looping);
      return this.executeAndReview(orchId, new Set(reworkReasonsBySubtask.keys()));
    }

    const finalSubtasks = run.subtasks.map((s) => ({
      ...s,
      locked: s.status === "done" && !reworkReasonsBySubtask.has(s.id) && s.conflictPaths.length === 0,
    }));

    this.captainOverrides.delete(orchId);
    this.stoppedIds.delete(orchId);
    const concluded = this.db.updateOrchestration(orchId, {
      phase: "concluded",
      subtasks: finalSubtasks,
      verdict: parsedVerdict,
    });
    return concluded ? this.emit(concluded) : run;
  }
}
