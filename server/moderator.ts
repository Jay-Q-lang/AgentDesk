import { ChatEngine } from "./chatEngine.ts";
import { HubDb } from "./db.ts";
import { EventBus } from "./events.ts";
import { PowerGate } from "./powerGate.ts";
import type { AgentId, ModeratorConfig, ModeratorStatus } from "./types.ts";

export interface ModeratorDecision {
  next: "continue" | "conclude";
  speakers: AgentId[];
  focus?: string;
}

const DECISION_BLOCK_RE = /```moderator-json\s*([\s\S]*?)```/i;
const UNCLOSED_DECISION_RE = /```moderator-json[\s\S]*$/i;

export function parseModeratorDecision(raw: string): { displayText: string; decision: ModeratorDecision | null } {
  const match = DECISION_BLOCK_RE.exec(raw);
  if (!match) {
    return { displayText: raw.replace(UNCLOSED_DECISION_RE, "").trim(), decision: null };
  }
  const displayText = raw.replace(DECISION_BLOCK_RE, "").trim();
  try {
    const parsed = JSON.parse(match[1].trim()) as {
      next?: unknown;
      speakers?: unknown;
      focus?: unknown;
    };
    const next = parsed.next === "conclude" ? "conclude" : "continue";
    const speakers = Array.isArray(parsed.speakers)
      ? parsed.speakers.filter((s): s is AgentId => typeof s === "string" && s.length > 0)
      : [];
    const focus = typeof parsed.focus === "string" ? parsed.focus.trim() : undefined;
    return { displayText, decision: { next, speakers, focus } };
  } catch {
    return { displayText, decision: null };
  }
}

interface ModeratorSession {
  conversationId: string;
  config: ModeratorConfig;
  running: boolean;
  round: number;
  currentSpeaker: AgentId | null;
  generation: number;
  pendingInterjectText: string | null;
  forceRedirected: boolean;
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

  interject(conversationId: string, text: string, mode: "gentle" | "force"): void {
    const s = this.sessions.get(conversationId);
    const cleaned = text.trim();
    if (!cleaned) throw new Error("插话内容不能为空");

    const userMsg = this.db.insertMessage({
      conversationId,
      role: "user",
      content: cleaned,
      isInterject: true,
      sourceChannel: "web",
    });
    this.events.publish({ type: "message.upsert", message: userMsg });

    if (!s || !s.running) return;
    s.pendingInterjectText = cleaned;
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
    const participants = config.participants.filter((id) => online.includes(id));
    if (participants.length === 0) {
      throw new Error("请至少选择一位当前在线的 AI 参与讨论");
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
      generation: 1,
      pendingInterjectText: null,
      forceRedirected: false,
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
      if (session.stopped || session.forceRedirected || session.generation !== roundGen || session.pendingInterjectText) {
        return;
      }
      session.currentSpeaker = speakers[0] ?? null;
      this.emitStatus(session);

      const speakerConv = this.db.getConversation(conversationId)!;
      const focusLine = focus ? `本轮聚焦：${focus}。` : "";
      const speakerGen = session.generation;

      await Promise.all(
        speakers.map(async (speakerId) => {
          if (session.stopped || session.generation !== speakerGen || session.forceRedirected) return;
          const myStance = normalized.stances?.[speakerId];
          const stanceLine = myStance ? `【你的固定立场/角色】${myStance}（请牢记并坚决站在你的立场发言，不要替对方说话）。` : "";
          const speakerPrompt = this.chatEngine.buildContextPrompt(speakerConv, speakerId, capability, {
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
              moderatorMeta: { round, part: "speak", focus },
            });
          } catch (err) {
            const notice = this.db.insertMessage({
              conversationId,
              role: "system",
              content: `成员发言异常，已暂停本轮：${err instanceof Error ? err.message : String(err)}`,
            });
            this.events.publish({ type: "message.upsert", message: notice });
            session.stopped = true;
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

        const interjectNote = session.pendingInterjectText
          ? `\n【最高优先级：用户刚刚插话】${session.pendingInterjectText}\n请立即围绕用户插话的新方向调整讨论！`
          : "";
        session.pendingInterjectText = null;
        session.forceRedirected = false;

        // 1. Facilitator speaks & decides next speakers or concludes
        session.currentSpeaker = normalized.facilitator;
        this.emitStatus(session);

        const latestConv = this.db.getConversation(conversationId)!;
        const stanceSummary = normalized.stances
          ? `成员立场：${Object.entries(normalized.stances)
              .map(([k, v]) => `${k}=${v}`)
              .join("；")}。`
          : "";
        const facilitatorInstruction = [
          `你现在是本群的「主理人」（第 ${round} 轮）。讨论目标：${normalized.goal}`,
          `可选发言成员 ID：${normalized.participants.join(", ")}。${stanceSummary}`,
          interjectNote,
          isLastRound
            ? "讨论已经历充分交锋，请用简明犀利的 4~6 句话做最终总结，并在回复最末尾附上控制块。"
            : round <= 3
              ? "【主持铁律】讨论才刚开始深入，**不要急着总结收尾！**只需用 1~2 句极简的话抓住刚才双方没回应的痛点或新矛盾，把麦交回给双方继续交锋（除非用户刚刚明确插话要求立刻结束，否则 next 必须选 \"continue\"，speakers 填上参与辩论的成员 ID）。千万别自己长篇大论抢辩手的戏！"
              : "【主持铁律】先判断双方是否真的聊透了：只要刚才还有一方抛出了未回应的尖锐质问、新案例或分歧仍在升级，就用 1~2 句极简串场把麦交回去继续打（选 \"continue\"）；**只有当双方明显开始车轱辘话重复旧观点、再聊已无新意，或已达成实质共识时**，才选 \"conclude\" 并给出 4~6 句最终总结。",
          '必须在回复最末尾附上如下格式的控制块（不要解释这个块）：\n```moderator-json\n{"next":"continue"或"conclude","speakers":["member_id"],"focus":"本轮聚焦点"}\n```',
        ]
          .filter(Boolean)
          .join("\n");

        const facPrompt = this.chatEngine.buildContextPrompt(latestConv, normalized.facilitator, capability, {
          extraInstruction: facilitatorInstruction,
        });

        let rawFacilitatorOutput = "";
        let facMsg;
        try {
          facMsg = await this.chatEngine.executeAgentTurn({
            conversationId,
            agentId: normalized.facilitator,
            prompt: facPrompt,
            capabilityOverride: capability,
            modelOverride: normalized.facilitatorModel,
            effortOverride: normalized.facilitatorEffort,
            moderatorMeta: { round, part: round === 1 ? "open" : isLastRound ? "conclude" : "facilitate" },
            displayTransform: (raw) => {
              rawFacilitatorOutput = raw;
              return parseModeratorDecision(raw).displayText;
            },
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
        // If user force-interjected while facilitator was speaking, grant bonus wrap-up round if on last round
        if (session.forceRedirected || session.generation !== roundGen) {
          if (isLastRound && !bonusGranted) {
            effectiveMaxRounds += 1;
            bonusGranted = true;
          }
          continue;
        }
        if (facMsg.status === "error") {
          break;
        }

        const parsed = parseModeratorDecision(rawFacilitatorOutput || facMsg.content);
        const shouldConclude = isLastRound || parsed.decision?.next === "conclude";

        if (shouldConclude) {
          const concludedMsg = this.db.updateMessage(facMsg.id, {
            moderatorMeta: { round, part: "conclude", focus: parsed.decision?.focus },
          });
          if (concludedMsg) this.events.publish({ type: "message.upsert", message: concludedMsg });
          break;
        }

        // 2. Pick speakers (run them CONCURRENTLY in each round for fast collaboration!)
        const requestedSpeakers = (parsed.decision?.speakers ?? []).filter((id) =>
          normalized.participants.includes(id)
        );
        const speakers = requestedSpeakers.length > 0 ? requestedSpeakers : fallbackSpeakers;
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
