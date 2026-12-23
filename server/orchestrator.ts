import crypto from "node:crypto";
import path from "node:path";
import { ChatEngine } from "./chatEngine.ts";
import { HubDb } from "./db.ts";
import { EventBus } from "./events.ts";
import { PowerGate } from "./powerGate.ts";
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

export function parsePlanJson(raw: string): RawSubtaskPlan[] | null {
  const m = PLAN_JSON_RE.exec(raw);
  if (!m) return null;
  try {
    const obj = JSON.parse(m[1].trim()) as { subtasks?: unknown };
    if (!Array.isArray(obj.subtasks)) return null;
    const out: RawSubtaskPlan[] = [];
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
      out.push({
        agentId: r.agentId as AgentId,
        role,
        capability,
        title,
        instructions,
        ownedPaths,
      });
    }
    return out.length > 0 ? out : null;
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
    return { summary, lockedItems, reworkItems };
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
}

export interface StartOrchestrationInput {
  facilitatorId: AgentId;
  goal: string;
  requireApproval?: boolean;
  participants?: AgentId[];
  sourceChannel?: "web" | "mobile";
}

export class LeadOrchestrator {
  private readonly db: HubDb;
  private readonly powerGate: PowerGate;
  private readonly events: EventBus;
  private readonly chatEngine: ChatEngine;
  private readonly stoppedIds = new Set<string>();

  constructor(deps: LeadOrchestratorDeps) {
    this.db = deps.db;
    this.powerGate = deps.powerGate;
    this.events = deps.events;
    this.chatEngine = deps.chatEngine;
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
    })!;
    return this.emit(updated);
  }

  async start(conversationId: string, input: StartOrchestrationInput): Promise<OrchestrationRun> {
    const conv = this.db.getConversation(conversationId);
    if (!conv) throw new Error("会话不存在");

    const goal = input.goal.trim();
    if (!goal) throw new Error("请输入需要主理人分工协作的需求");

    this.powerGate.assertCallable(input.facilitatorId);
    const online = this.powerGate.onlineAgentIds();
    const participants = (input.participants?.length ? input.participants : online).filter((id) => online.includes(id));
    if (participants.length === 0) {
      throw new Error("当前没有已启动的在线 AI，请先在电源总闸启动成员");
    }

    // Record user's macro request in chat stream
    const userMsg = this.db.insertMessage({
      conversationId,
      role: "user",
      content: goal,
      sourceChannel: input.sourceChannel ?? "web",
    });
    this.events.publish({ type: "message.upsert", message: userMsg });

    if (!conv.isHall && (conv.title === "新话题" || !conv.title.trim())) {
      const renamed = this.db.updateConversation(conv.id, { title: goal.slice(0, 22) });
      if (renamed) this.events.publish({ type: "conversation.upsert", conversation: renamed });
    }

    let run = this.db.insertOrchestration({
      conversationId,
      round: 1,
      phase: "decomposing",
      facilitatorId: input.facilitatorId,
      goal,
      requireApproval: Boolean(input.requireApproval),
      subtasks: [],
    });
    this.emit(run);

    // Phase 1: Captain decomposes into non-overlapping subtasks with file ownership
    const rosterDesc = participants
      .map((id) => {
        const a = this.powerGate.getAgent(id);
        return `- ${id}（名称：${a.name}，默认角色：${a.defaultRole ?? "executor"}，默认能力：${a.capability}）`;
      })
      .join("\n");

    const planPrompt = this.chatEngine.buildContextPrompt(conv, input.facilitatorId, "chat_only", {
      excludeMessageId: userMsg.id,
      extraInstruction: [
        `你是本轮「主理人（Captain）」。请将用户需求拆解为可并行执行、互不重叠的子任务，分配给以下在线成员：`,
        rosterDesc,
        `用户需求：${goal}`,
        `核心规则：`,
        `1. 避免重复劳动，每人负责独立职责（例如一位负责执行写代码 work_chat，另一位负责 Critic 安全/逻辑复核 chat_only，或各自负责不同文件）。`,
        `2. 严禁把同一个文件分给两位 work_chat 成员同时修改，必须在 ownedPaths 中划清文件边界。`,
        `3. 回复末尾必须附带严格 JSON 代码块：\n\`\`\`plan-json\n{"subtasks":[{"agentId":"doubao","role":"executor","capability":"work_chat","title":"简短任务名","instructions":"给该成员的清晰指令","ownedPaths":["示例.ts"]}]}\n\`\`\``,
      ].join("\n"),
    });

    let rawPlan = "";
    const planMsg = await this.chatEngine.executeAgentTurn({
      conversationId,
      agentId: input.facilitatorId,
      prompt: planPrompt,
      capabilityOverride: "chat_only",
      displayTransform: (raw) => {
        rawPlan = raw;
        return raw.replace(PLAN_JSON_RE, "").trim() || "主理人已完成本轮分工拆解。";
      },
    });

    if (this.stoppedIds.has(run.id)) return this.db.getOrchestration(run.id)!;

    const parsed = parsePlanJson(rawPlan || planMsg.content);
    const validRaw = (parsed ?? []).filter((st) => participants.includes(st.agentId));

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
        : participants.map((id, idx) => {
            const a = this.powerGate.getAgent(id);
            const isCritic = idx > 0 && participants.length > 1;
            return {
              id: crypto.randomUUID(),
              agentId: id,
              role: isCritic ? "critic" : "executor",
              capability: isCritic ? "chat_only" : a.capability,
              title: isCritic ? "交叉复核与盲点检查" : "核心方案实现",
              instructions: isCritic
                ? `请以复核官（Critic）身份审查需求「${goal}」的风险、边界条件与改进建议。`
                : `请完成用户需求：${goal}`,
              ownedPaths: [],
              status: "pending",
              artifactIds: [],
              conflictPaths: [],
            };
          });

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

    // Build other agents' ownedPaths so each worker knows what NOT to touch
    const otherOwnedBySubtask = (selfId: string): string[] =>
      run!.subtasks.filter((s) => s.id !== selfId).flatMap((s) => s.ownedPaths);

    // Phase 2: Execute all assigned subtasks TRULY CONCURRENTLY!
    const updateSubtask = (subtaskId: string, patch: Partial<OrchestrationSubtask>) => {
      const latest = this.db.getOrchestration(orchId);
      if (!latest) return;
      const nextList = latest.subtasks.map((s) => (s.id === subtaskId ? { ...s, ...patch } : s));
      const next = this.db.updateOrchestration(orchId, { subtasks: nextList })!;
      this.emit(next);
    };

    await Promise.all(
      toRun.map(async (st) => {
        if (this.stoppedIds.has(orchId)) return;
        updateSubtask(st.id, { status: "running", conflictPaths: [] });

        const forbiddenOthers = otherOwnedBySubtask(st.id);
        const boundaryNote = [
          `【主理人派发子任务】${st.title}`,
          `【你的角色】${st.role === "critic" ? "复核挑刺官 (Critic)" : st.role === "thinker" ? "方案智囊" : "执行干将"}`,
          `【具体要求】${st.instructions}`,
          st.ownedPaths.length > 0 ? `【允许你负责修改的文件范围】${st.ownedPaths.join(", ")}` : "",
          forbiddenOthers.length > 0 ? `【禁止修改以下由其他成员负责的文件】${forbiddenOthers.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("\n");

        const prompt = this.chatEngine.buildContextPrompt(conv, st.agentId, st.capability, {
          extraInstruction: boundaryNote,
        });

        try {
          const msg = await this.chatEngine.executeAgentTurn({
            conversationId: conv.id,
            agentId: st.agentId,
            prompt,
            capabilityOverride: st.capability,
            recordedTurnFiles,
          });

          const arts = this.db.listArtifacts(conv.id).filter((a) => a.messageId === msg.id);
          // Out-of-bounds conflict detection against other subtasks' ownedPaths
          const conflictPaths: string[] = [];
          for (const art of arts) {
            if (forbiddenOthers.length > 0 && matchesOwnedPath(art.path, forbiddenOthers, conv.workDir)) {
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
      })
    );

    if (this.stoppedIds.has(orchId)) return this.db.getOrchestration(orchId)!;

    // Phase 3: Captain reviews concurrent results & outputs locked vs rework verdict
    run = this.db.updateOrchestration(orchId, { phase: "reviewing" })!;
    this.emit(run);

    const reportLines = run.subtasks.map((st) => {
      const name = this.powerGate.getAgent(st.agentId).name;
      const conflictNote = st.conflictPaths.length ? ` ⚠️越界冲突文件: ${st.conflictPaths.join(", ")}` : "";
      return `- [${st.id}] ${name} (${st.title}) 状态:${st.status}${conflictNote}\n  摘要: ${st.summary ?? "无"}`;
    });

    const verdictPrompt = this.chatEngine.buildContextPrompt(conv, run.facilitatorId, "chat_only", {
      extraInstruction: [
        `你是主理人，本轮并发子任务已全部交卷，请你做最终验收并明确区分「哪些已通过锁定不动」与「哪些需要定向返工」：`,
        `总目标：${run.goal}`,
        `成员交卷情况：\n${reportLines.join("\n")}`,
        `请给出精炼清晰的总结，并在末尾附带 JSON：\n\`\`\`verdict-json\n{"summary":"一句话总验收结论","lockedItems":["已通过不用重改的项"],"reworkItems":[{"subtaskId":"如需返工填ID","agentId":"成员id","reason":"为什么重改"}]}\n\`\`\``,
      ].join("\n\n"),
    });

    let rawVerdict = "";
    const verdictMsg = await this.chatEngine.executeAgentTurn({
      conversationId: conv.id,
      agentId: run.facilitatorId,
      prompt: verdictPrompt,
      capabilityOverride: "chat_only",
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

    const reworkIdSet = new Set(parsedVerdict.reworkItems.map((r) => r.subtaskId).filter(Boolean));
    const finalSubtasks = run.subtasks.map((s) => ({
      ...s,
      locked: s.status === "done" && !reworkIdSet.has(s.id) && s.conflictPaths.length === 0,
    }));

    const concluded = this.db.updateOrchestration(orchId, {
      phase: "concluded",
      subtasks: finalSubtasks,
      verdict: parsedVerdict,
    })!;
    return this.emit(concluded);
  }
}
