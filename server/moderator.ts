import { ChatEngine } from "./chatEngine.ts";
import { HubDb } from "./db.ts";
import { EventBus } from "./events.ts";
import { PowerGate } from "./powerGate.ts";
import type { AgentId, ModeratorConfig, ModeratorStatus } from "./types.ts";

export type ModeratorAction = "silent_next" | "steer" | "conclude";

export interface ModeratorDecision {
  action: ModeratorAction;
  next: "continue" | "conclude";
  speakers: AgentId[];
  focus?: string;
  message?: string;
}

const DECISION_BLOCK_RE = /```moderator-json\s*([\s\S]*?)```/i;
const UNCLOSED_DECISION_RE = /```moderator-json[\s\S]*$/i;

export function parseModeratorDecision(raw: string): { displayText: string; decision: ModeratorDecision | null } {
  const match = DECISION_BLOCK_RE.exec(raw);
  const outerText = match ? raw.replace(DECISION_BLOCK_RE, "").trim() : raw.replace(UNCLOSED_DECISION_RE, "").trim();
  const jsonCandidate = match ? match[1].trim() : raw.trim().startsWith("{") ? raw.trim() : null;
  if (!jsonCandidate) {
    return { displayText: outerText, decision: null };
  }
  try {
    const parsed = JSON.parse(jsonCandidate) as {
      action?: unknown;
      next?: unknown;
      speakers?: unknown;
      focus?: unknown;
      message?: unknown;
    };
    const rawAction = typeof parsed.action === "string" ? parsed.action.trim() : "";
    let action: ModeratorAction;
    if (rawAction === "silent_next" || rawAction === "steer" || rawAction === "conclude") {
      action = rawAction;
    } else if (parsed.next === "conclude") {
      action = "conclude";
    } else {
      action = outerText ? "steer" : "silent_next";
    }
    const next = action === "conclude" ? "conclude" : "continue";
    const speakers = Array.isArray(parsed.speakers)
      ? parsed.speakers.filter((s): s is AgentId => typeof s === "string" && s.length > 0)
      : [];
    const focus = typeof parsed.focus === "string" && parsed.focus.trim() ? parsed.focus.trim() : undefined;
    const msgField = typeof parsed.message === "string" && parsed.message.trim() ? parsed.message.trim() : undefined;
    const message = msgField ?? (outerText || undefined);
    return { displayText: message ?? outerText, decision: { action, next, speakers, focus, message } };
  } catch {
    return { displayText: outerText, decision: null };
  }
}

interface ModeratorSession {
  conversationId: string;
  config: ModeratorConfig;
  running: boolean;
  round: number;
  currentSpeaker: AgentId | null;
  phase: "speaking" | "checking" | "concluding";
  generation: number;
  pendingInterjectText: string | null;
  attachmentPaths: string[];
  forceRedirected: boolean;
  concludeRequested: boolean;
  stopped: boolean;
}

export interface ModeratorEngineDeps {
  db: HubDb;
  powerGate: PowerGate;
  events: EventBus;
  chatEngine: ChatEngine;
}

export class ModeratorEngine {
  private readonly db: HubDb;
  private readonly powerGate: PowerGate;
  private readonly events: EventBus;
  private readonly chatEngine: ChatEngine;
  private readonly sessions = new Map<string, ModeratorSession>();

  constructor(deps: ModeratorEngineDeps) {
    this.db = deps.db;
    this.powerGate = deps.powerGate;
    this.events = deps.events;
    this.chatEngine = deps.chatEngine;
  }

  getStatus(conversationId: string): ModeratorStatus {
    const s = this.sessions.get(conversationId);
    if (!s) {
      return { conversationId, running: false, round: 0, maxRounds: 5 };
    }
    return {
      conversationId,
      running: s.running,
      round: s.round,
      maxRounds: s.config.maxRounds,
      facilitator: s.config.facilitator,
      currentSpeaker: s.currentSpeaker,
      phase: s.phase,
      pendingInterject: Boolean(s.pendingInterjectText),
    };
  }

  private emitStatus(s: ModeratorSession): void {
    this.events.publish({ type: "moderator.status", status: this.getStatus(s.conversationId) });
  }

  stop(conversationId: string): void {
    const s = this.sessions.get(conversationId);
    if (!s) return;
    s.stopped = true;
    s.running = false;
    s.generation += 1;
    s.currentSpeaker = null;
    this.chatEngine.abortConversation(conversationId);
    this.emitStatus(s);
  }

  concludeNow(conversationId: string): void {
    const s = this.sessions.get(conversationId);
    if (!s || !s.running) return;
    s.concludeRequested = true;
    s.phase = "concluding";
    s.generation += 1;
    this.chatEngine.abortConversation(conversationId);
    this.emitStatus(s);
  }

  interject(conversationId: string, text: string, mode: "gentle" | "force", attachmentIds?: string[]): void {
    const s = this.sessions.get(conversationId);
    const cleaned = text.trim();
    const ids = Array.isArray(attachmentIds) ? attachmentIds.filter(Boolean) : [];
    if (!cleaned && ids.length === 0) throw new Error("插话内容不能为空");

    const userMsg = this.db.insertMessage({
      conversationId,
      role: "user",
      content: cleaned || "（发送了图片/资料附件）",
      isInterject: true,
      sourceChannel: "web",
    });
    this.events.publish({ type: "message.upsert", message: userMsg });

    const attached = ids.length > 0 ? this.db.attachArtifactsToMessage(ids, conversationId, userMsg.id) : [];
    for (const art of attached) {
      this.events.publish({ type: "artifact.created", artifact: art });
    }

    if (!s || !s.running) return;
    const newPaths = attached.map((a) => a.path);
    for (const p of newPaths) {
      if (!s.attachmentPaths.includes(p)) s.attachmentPaths.push(p);
    }
    const attachNote =
      attached.length > 0
        ? `\n（用户随插话附带了 ${attached.length} 份图片/资料，请务必读取查看：${attached.map((a) => a.path).join("、")}）`
        : "";
    s.pendingInterjectText = `${cleaned || "请查看我刚发的图片/资料"}${attachNote}`;
    if (mode === "force") {
      s.forceRedirected = true;
      s.generation += 1;
      this.chatEngine.abortConversation(conversationId);
    }
    this.emitStatus(s);
  }

  async start(conversationId: string, config: ModeratorConfig, seedTopic?: string): Promise<void> {
    const conv = this.db.getConversation(conversationId);
    if (!conv) throw new Error("会话不存在");

    const online = this.powerGate.onlineAgentIds();
    this.powerGate.assertCallable(config.facilitator);
    const initMuted = new Set(conv.mutedAgents ?? []);
    const participants = config.participants.filter((id) => online.includes(id) && !initMuted.has(id));
    if (participants.length === 0) {
      throw new Error("请至少选择一位当前在线且未禁言的 AI 参与讨论");
    }

    const normalized: ModeratorConfig = {
      enabled: true,
      facilitator: config.facilitator,
      facilitatorModel: config.facilitatorModel?.trim() || undefined,
      facilitatorEffort: config.facilitatorEffort?.trim() || undefined,
      participants,
      maxRounds: Math.max(1, Math.min(20, Math.round(config.maxRounds || 12))),
      allowWrite: Boolean(config.allowWrite),
      goal: config.goal?.trim() || "围绕用户最新话题充分讨论、互相质疑与补充，聊透达成清晰结论后主动收口。",
      stances: config.stances,
      initialSpeakers: config.initialSpeakers?.filter((id) => participants.includes(id)),
      initialFocus: config.initialFocus?.trim() || undefined,
    };

    // Stop any previous loop on this conversation cleanly
    if (this.sessions.get(conversationId)?.running) {
      this.stop(conversationId);
    }

    this.db.updateConversation(conversationId, { moderatorConfig: normalized });

    if (seedTopic?.trim()) {
      const seedMsg = this.db.insertMessage({
        conversationId,
        role: "user",
        content: seedTopic.trim(),
        sourceChannel: "web",
      });
      this.events.publish({ type: "message.upsert", message: seedMsg });
    }

    const session: ModeratorSession = {
      conversationId,
      config: normalized,
      running: true,
      round: 0,
      currentSpeaker: null,
      phase: "speaking",
      generation: 1,
      pendingInterjectText: null,
      attachmentPaths: [...(config.attachmentPaths ?? [])],
      forceRedirected: false,
      concludeRequested: false,
      stopped: false,
    };
    this.sessions.set(conversationId, session);
    this.emitStatus(session);

    const capability = normalized.allowWrite ? "work_chat" : "chat_only";
    // Include ALL participants (including same-AI chatter seat if user assigned roles/stances!)
    const nonFacilitators = normalized.participants.filter((id) => id !== normalized.facilitator);
    const fallbackSpeakers =
      normalized.stances && Object.keys(normalized.stances).length > 0
        ? normalized.participants
        : nonFacilitators.length > 0
          ? nonFacilitators
          : [normalized.facilitator];

    let effectiveMaxRounds = normalized.maxRounds;
    let bonusGranted = false;

    const runSpeakersRound = async (
      round: number,
      roundGen: number,
      speakers: AgentId[],
      focus?: string
    ): Promise<void> => {
      if (session.stopped || session.concludeRequested || session.forceRedirected || session.generation !== roundGen || session.pendingInterjectText) {
        return;
      }
      const speakerConv = this.db.getConversation(conversationId)!;
      const liveMuted = new Set(speakerConv.mutedAgents ?? []);
      const activeSpeakers = speakers.filter((id) => !liveMuted.has(id));
      if (activeSpeakers.length === 0) return;

      session.phase = "speaking";
      session.currentSpeaker = activeSpeakers[0] ?? null;
      this.emitStatus(session);

      const focusLine = focus ? `本轮聚焦：${focus}。` : "";
      const speakerGen = session.generation;

      await Promise.allSettled(
        activeSpeakers.map(async (speakerId) => {
          if (session.stopped || session.generation !== speakerGen || session.forceRedirected) return;
          const myStance = normalized.stances?.[speakerId];
          const stanceLine = myStance ? `【你的固定立场/角色】${myStance}（请牢记并坚决站在你的立场发言，不要替对方说话）。` : "";
          const speakerPrompt = this.chatEngine.buildContextPrompt(speakerConv, speakerId, capability, {
            attachmentPaths: session.attachmentPaths.length > 0 ? session.attachmentPaths : undefined,
            extraInstruction: [
              `当前是群聊自由交锋第 ${round} 轮。${focusLine}`,
              stanceLine,
              round === 1
                ? "请直接亮出你的 1~2 个核心观点（口语化、像群聊辩论发言，控制在 3~5 句话、150~240 字以内，严禁写长篇论文或大表格）。"
                : "请直接针对对方刚才说的具体观点进行反驳、追问或补刀（口语化、犀利直接，控制在 3~5 句话、150~240 字以内，不要重复上一轮说过的话，不要写长文）。",
            ]
              .filter(Boolean)
              .join("\n"),
          });
          try {
            await this.chatEngine.executeAgentTurn({
              conversationId,
              agentId: speakerId,
              prompt: speakerPrompt,
              capabilityOverride: capability,
              attachmentPaths: session.attachmentPaths.length > 0 ? session.attachmentPaths : undefined,
              moderatorMeta: { round, part: "speak", focus },
            });
          } catch (err) {
            // Fault-tolerant: skip ONLY the failing/offline speaker instead of killing the entire discussion!
            const name = this.powerGate.getAgent(speakerId).name;
            const notice = this.db.insertMessage({
              conversationId,
              role: "system",
              content: `已跳过「${name}」本轮发言（${err instanceof Error ? err.message : String(err)}），其余成员继续。`,
            });
            this.events.publish({ type: "message.upsert", message: notice });
          }
        })
      );
    };

    try {
      // If LeadOrchestrator already opened Round 1, kick off the debaters/participants immediately!
      let startRound = 1;
      if (normalized.initialSpeakers && normalized.initialSpeakers.length > 0) {
        session.round = 1;
        await runSpeakersRound(1, session.generation, normalized.initialSpeakers, normalized.initialFocus);
        startRound = 2;
      }

      for (let round = startRound; round <= effectiveMaxRounds; round++) {
        if (session.stopped) break;
        session.round = round;
        const roundGen = session.generation;
        const isLastRound = round === effectiveMaxRounds;
        const mustConclude = isLastRound || session.concludeRequested;

        const interjectNote = session.pendingInterjectText
          ? `\n【最高优先级：用户刚刚插话】${session.pendingInterjectText}\n请立即围绕用户插话的新方向牵引大家继续讨论（或按用户要求收口）！`
          : "";
        const hadInterject = Boolean(session.pendingInterjectText);
        session.pendingInterjectText = null;
        session.forceRedirected = false;

        // 1. Captain silently monitors the room and decides: silent_next | steer | conclude
        session.phase = mustConclude ? "concluding" : "checking";
        session.currentSpeaker = normalized.facilitator;
        this.emitStatus(session);

        const latestConv = this.db.getConversation(conversationId)!;
        const stanceSummary = normalized.stances
          ? `成员立场：${Object.entries(normalized.stances)
              .map(([k, v]) => `${k}=${v}`)
              .join("；")}。`
          : "";

        const publishCaptainMessage = (
          content: string,
          part: "open" | "facilitate" | "conclude",
          focus: string | undefined,
          meta: { model: string | null; effort: string | null; durationMs: number }
        ) => {
          const clean = content.trim();
          if (!clean) return;
          const m = this.db.insertMessage({
            conversationId,
            role: "assistant",
            agentId: normalized.facilitator,
            model: meta.model,
            effort: meta.effort,
            capability: "chat_only",
            status: "done",
            content: clean,
            durationMs: meta.durationMs,
            moderatorMeta: { round, part, focus },
          });
          this.events.publish({ type: "message.upsert", message: m });
        };

        // If user clicked "收口总结" or hit the final safety round, stream a clean post-meeting summary visibly!
        if (mustConclude) {
          const concludePrompt = this.chatEngine.buildContextPrompt(latestConv, normalized.facilitator, "chat_only", {
            extraInstruction: [
              `你现在是本群的「主理人」，讨论即将结束，请给出一份清晰精炼的「会后总结」（不需要写控制块）。`,
              `讨论目标：${normalized.goal}`,
              interjectNote,
              `格式要求（简洁有力，控制在 250~400 字）：`,
              `1. 核心交锋点（双方真正在争的 1~2 个本质分歧）`,
              `2. 各方最有价值的洞察（简短提炼，不流水账）`,
              `3. 会后结论 / 可落地建议`,
            ]
              .filter(Boolean)
              .join("\n"),
          });
          try {
            const summaryMsg = await this.chatEngine.executeAgentTurn({
              conversationId,
              agentId: normalized.facilitator,
              prompt: concludePrompt,
              capabilityOverride: "chat_only",
              modelOverride: normalized.facilitatorModel,
              effortOverride: normalized.facilitatorEffort,
              moderatorMeta: { round, part: "conclude" },
              displayTransform: (raw) => parseModeratorDecision(raw).displayText || raw.trim(),
            });
            // Persist post-meeting summary straight onto the room's living whiteboard ("群公告")!
            if (summaryMsg.status === "done" && summaryMsg.content.trim()) {
              const updatedConv = this.db.updateConversation(conversationId, {
                board: summaryMsg.content.trim().slice(0, 1500),
              });
              if (updatedConv) this.events.publish({ type: "conversation.upsert", conversation: updatedConv });
            }
          } catch (err) {
            const notice = this.db.insertMessage({
              conversationId,
              role: "system",
              content: `主理人会后总结中断：${err instanceof Error ? err.message : String(err)}`,
            });
            this.events.publish({ type: "message.upsert", message: notice });
          }
          break;
        }

        // Re-check live mutedAgents each round; if all participants were muted mid-discussion, conclude cleanly!
        const liveMutedRound = new Set(latestConv.mutedAgents ?? []);
        const eligibleParticipants = normalized.participants.filter((id) => !liveMutedRound.has(id));
        if (eligibleParticipants.length === 0) {
          const notice = this.db.insertMessage({
            conversationId,
            role: "system",
            content: "本群讨论成员均已禁言，主理人已自动收口结束本轮讨论。",
          });
          this.events.publish({ type: "message.upsert", message: notice });
          break;
        }

        // Silent director check: Captain DOES NOT speak every round!
        const facilitatorInstruction = [
          `你现在是本群的「隐形主理人（旁听控场）」（第 ${round} 轮）。讨论目标：${normalized.goal}`,
          `可选发言成员 ID（已自动排除禁言成员）：${eligibleParticipants.join(", ")}。${stanceSummary}`,
          interjectNote,
          `【核心控场原则 — 绝对不要每轮都跳出来总结！】`,
          `1. **silent_next（默认首选）**：只要成员们目前紧扣主题、有来有回在交锋（特别是前 3 轮刚开始深入时），你应该保持静默不发言，让成员直接接着互怼/深聊！message 留空 ""，只在 focus 里写一句给下一轮的隐形聚焦提示即可。`,
          `2. **steer（按需简短牵引）**：只有在出现「有人跑偏话题」「双方各说各话没接对方痛点」「讨论卡住需要切入更深一层」或「用户刚刚插话需要转方向」时，才选 steer，并在 message 里写 **1~2 句精炼插播语**拉回主线（绝对不要做长总结！）。`,
          `3. **conclude（会后总结）**：只有在第 4 轮之后、双方观点明显开始车轱辘话重复旧论点、再聊已无新意或已达成实质共识（或用户插话明确要求结束）时，才选 conclude，并在 message 里写一份精炼的「会后总结」（核心分歧 + 双方精华洞察 + 最终结论，250~400 字）。`,
          `只输出一个严格的 JSON 代码块（不要在代码块外废话）：\n\`\`\`moderator-json\n{"action":"silent_next"或"steer"或"conclude","speakers":["member_id"],"focus":"下一轮聚焦点","message":"仅 steer 或 conclude 时填写要发到群里的话，silent_next 必须为空字符串"}\n\`\`\``,
        ]
          .filter(Boolean)
          .join("\n");

        const facPrompt = this.chatEngine.buildContextPrompt(latestConv, normalized.facilitator, "chat_only", {
          attachmentPaths: session.attachmentPaths.length > 0 ? session.attachmentPaths : undefined,
          extraInstruction: facilitatorInstruction,
        });

        let silentRes;
        try {
          silentRes = await this.chatEngine.runSilentPrompt({
            conversationId,
            agentId: normalized.facilitator,
            prompt: facPrompt,
            modelOverride: normalized.facilitatorModel,
            effortOverride: normalized.facilitatorEffort,
            attachmentPaths: session.attachmentPaths.length > 0 ? session.attachmentPaths : undefined,
          });
        } catch (err) {
          const notice = this.db.insertMessage({
            conversationId,
            role: "system",
            content: `主理人讨论已停止：${err instanceof Error ? err.message : String(err)}`,
          });
          this.events.publish({ type: "message.upsert", message: notice });
          break;
        }

        if (session.stopped) break;
        if (session.concludeRequested) {
          // Immediately run one wrap-up round on next loop iteration
          if (isLastRound && !bonusGranted) {
            effectiveMaxRounds += 1;
            bonusGranted = true;
          }
          continue;
        }
        if (session.forceRedirected || session.generation !== roundGen) {
          if (isLastRound && !bonusGranted) {
            effectiveMaxRounds += 1;
            bonusGranted = true;
          }
          continue;
        }
        if (silentRes.status === "error") {
          const notice = this.db.insertMessage({
            conversationId,
            role: "system",
            content: `主理人旁听异常，已暂停：${silentRes.errorText || "未知错误"}`,
          });
          this.events.publish({ type: "message.upsert", message: notice });
          break;
        }

        const parsed = parseModeratorDecision(silentRes.content);
        const action: ModeratorAction = parsed.decision?.action ?? (parsed.displayText ? "steer" : "silent_next");

        // Handle conclude
        if (action === "conclude") {
          const summaryText = parsed.decision?.message || parsed.displayText || "本轮讨论已达成共识并收口。";
          publishCaptainMessage(summaryText, "conclude", parsed.decision?.focus, silentRes);
          const updatedConv = this.db.updateConversation(conversationId, {
            board: summaryText.trim().slice(0, 1500),
          });
          if (updatedConv) this.events.publish({ type: "conversation.upsert", conversation: updatedConv });
          break;
        }

        // Only post a visible Captain bubble when steering (or opening round 1 when moderator.start was called directly)
        if (action === "steer" || (round === 1 && startRound === 1) || hadInterject) {
          const steerText = parsed.decision?.message || parsed.displayText;
          if (steerText) {
            publishCaptainMessage(steerText, round === 1 && startRound === 1 ? "open" : "facilitate", parsed.decision?.focus, silentRes);
          }
        }
        // When action === "silent_next": ZERO Captain bubble posted! Participants clash cleanly back-to-back!

        const requestedSpeakers = (parsed.decision?.speakers ?? []).filter((id) =>
          eligibleParticipants.includes(id)
        );
        const liveFallback = fallbackSpeakers.filter((id) => eligibleParticipants.includes(id));
        const speakers =
          requestedSpeakers.length > 0
            ? requestedSpeakers
            : liveFallback.length > 0
              ? liveFallback
              : eligibleParticipants;
        await runSpeakersRound(round, roundGen, speakers, parsed.decision?.focus);
      }
    } finally {
      // Only clear live state if this session is still the active session for this conversation!
      if (this.sessions.get(conversationId) === session) {
        session.running = false;
        session.currentSpeaker = null;
        this.emitStatus(session);
      }
    }
  }
}
