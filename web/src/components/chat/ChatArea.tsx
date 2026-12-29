import { useEffect, useMemo, useRef } from "react";
import { Crown, Flag, GitBranch, Sparkles, Zap } from "lucide-react";
import type {
  AgentConfig,
  Artifact,
  BriefingSnapshot,
  Conversation,
  DomesticAgentId,
  HorseRaceRun,
  LedgerTask,
  Message,
  OrchestrationRun,
} from "../../../../server/types";
import { BriefingCard } from "./BriefingCard";
import type { ComposerMode } from "./Composer";
import { HorseRaceCard } from "./HorseRaceCard";
import { MessageBubble } from "./MessageBubble";
import { OrchestrationCard } from "./OrchestrationCard";
import { AgentBrandIcon } from "../PowerPopover";

export function ChatArea({
  conversation,
  messages,
  orchestrations,
  races,
  raceBusyId,
  artifacts,
  agents,
  briefing,
  ledgerTasks,
  onResumeLedgerTask,
  onSnoozeLedgerTask,
  onCompleteLedgerTask,
  onAddLedgerTask,
  onExtractLedgerTasks,
  onClarifyToday,
  onRefreshBriefing,
  onReopenBriefing,
  onDismissBriefing,
  onQuote,
  onPeerReview,
  onRetry,
  onHandoff,
  onRememberRule,
  onSaveTodo,
  onSplitFromHere,
  onBranchFromHere,
  onStop,
  onPreviewArtifact,
  onOpenPower,
  onJumpToConversation,
  onApproveOrchestration,
  onReworkOrchestration,
  onStopOrchestration,
  onMergeRaceWinner,
  onDiscardRace,
  onStopRace,
  onPickQuickMode,
  onPickSuggestion,
  onOpenReview,
}: {
  conversation: Conversation | null;
  messages: Message[];
  orchestrations: OrchestrationRun[];
  races: HorseRaceRun[];
  raceBusyId?: string | null;
  artifacts: Artifact[];
  agents: AgentConfig[];
  briefing: BriefingSnapshot | null;
  ledgerTasks: LedgerTask[];
  onResumeLedgerTask: (task: LedgerTask) => Promise<void>;
  onSnoozeLedgerTask: (task: LedgerTask) => Promise<void>;
  onCompleteLedgerTask: (task: LedgerTask) => Promise<void>;
  onAddLedgerTask: (title: string) => Promise<void>;
  onExtractLedgerTasks: () => Promise<void>;
  onClarifyToday: () => Promise<void>;
  onRefreshBriefing: () => Promise<void>;
  onReopenBriefing: () => Promise<void>;
  onDismissBriefing: () => Promise<void>;
  onQuote: (msg: Message) => void;
  onPeerReview: (msg: Message) => void;
  onRetry: (msg: Message) => void;
  onHandoff: (msg: Message, targetAgentId: "doubao" | "workbuddy") => void;
  onRememberRule: (msg: Message) => void;
  onSaveTodo: (msg: Message) => void;
  onSplitFromHere: (msg: Message) => void;
  onBranchFromHere: (msg: Message) => void;
  onStop: (msgId: string) => void;
  onPreviewArtifact: (art: Artifact) => void;
  onOpenPower: () => void;
  onJumpToConversation: (id: string) => void;
  onApproveOrchestration: (orchId: string) => void;
  onReworkOrchestration: (orchId: string, subtaskId: string, note?: string) => void;
  onStopOrchestration: (orchId: string) => void;
  onMergeRaceWinner: (raceId: string, agentId?: DomesticAgentId) => void | Promise<void>;
  onDiscardRace: (raceId: string) => void | Promise<void>;
  onStopRace: (raceId: string) => void;
  onPickQuickMode: (mode: ComposerMode) => void;
  onPickSuggestion?: (prompt: string) => void;
  onOpenReview?: (worktreeId?: string) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);
  const prevCountRef = useRef(0);
  const onlineCount = agents.filter((a) => !a.locked && a.power === "on").length;
  const typingAgents = useMemo(() => {
    const ids = new Set(
      messages
        .filter((m) => m.role === "assistant" && m.agentId && (m.status === "running" || m.status === "queued"))
        .map((m) => m.agentId!)
    );
    return agents.filter((a) => ids.has(a.id));
  }, [messages, agents]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    isNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
  };

  useEffect(() => {
    const totalCount = messages.length + orchestrations.length + races.length;
    const added = totalCount > prevCountRef.current;
    prevCountRef.current = totalCount;
    if (isNearBottomRef.current || (added && messages[messages.length - 1]?.role === "user")) {
      bottomRef.current?.scrollIntoView({ behavior: added ? "smooth" : "auto", block: "end" });
    }
  }, [messages.length, orchestrations.length, races.length, messages[messages.length - 1]?.content.length]);

  const msgMap = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);

  // Merge messages, Orchestration Cards, and Horse Race Cards cleanly in chronological order
  const timeline = useMemo(() => {
    const items: Array<
      | { kind: "msg"; at: string; msg: Message }
      | { kind: "orch"; at: string; run: OrchestrationRun }
      | { kind: "race"; at: string; race: HorseRaceRun }
    > = [
      ...messages.map((msg) => ({ kind: "msg" as const, at: msg.createdAt, msg })),
      ...orchestrations.map((run) => ({ kind: "orch" as const, at: run.createdAt, run })),
      ...races.map((race) => ({ kind: "race" as const, at: race.createdAt, race })),
    ];
    return items.sort((a, b) => a.at.localeCompare(b.at));
  }, [messages, orchestrations, races]);

  return (
    <div ref={scrollRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto px-3 py-4 md:px-6">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-4">
        {(conversation?.isHall || (briefing && briefing.stalledCount > 0)) && (
          <BriefingCard
            briefing={briefing}
            tasks={ledgerTasks}
            agents={agents}
            onResume={onResumeLedgerTask}
            onSnooze={onSnoozeLedgerTask}
            onComplete={onCompleteLedgerTask}
            onAddQuick={onAddLedgerTask}
            onExtract={onExtractLedgerTasks}
            onClarify={onClarifyToday}
            onRefresh={onRefreshBriefing}
            onReopen={onReopenBriefing}
            onDismiss={onDismissBriefing}
          />
        )}

        {conversation?.branchSummary && (
          <div
            className="rounded-2xl border p-3.5 text-xs"
            style={{
              borderColor: "var(--hub-border)",
              background: "var(--hub-surface)",
              boxShadow: "var(--hub-shadow-card)",
            }}
          >
            <div className="mb-1.5 flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 font-semibold" style={{ color: "var(--hub-accent)" }}>
                <GitBranch size={13} />
                继承前情记忆的新枝话题
              </span>
              {conversation.parentConversationId && (
                <button
                  type="button"
                  onClick={() => onJumpToConversation(conversation.parentConversationId!)}
                  className="text-[11px] hover:underline"
                  style={{ color: "var(--hub-accent)" }}
                >
                  回到原话题 →
                </button>
              )}
            </div>
            <div className="whitespace-pre-wrap leading-relaxed" style={{ color: "var(--hub-text-secondary)" }}>
              {conversation.branchSummary}
            </div>
          </div>
        )}

        {/* Flagship empty state with scenario quick-mode cards */}
        {timeline.length === 0 && (
          <div className="my-8 flex flex-col items-center text-center">
            <img src="/brands/hub-icon.svg" alt="" className="mb-3 h-12 w-12 rounded-2xl shadow-sm" />
            <h2 className="text-[17px] font-semibold tracking-tight">
              {conversation?.isHall ? "日常协作大厅" : conversation?.title ?? "新话题"}
            </h2>
            <p className="mt-1 max-w-lg text-xs leading-relaxed" style={{ color: "var(--hub-text-muted)" }}>
              多 AI 并发协作指挥台 · 打 <code className="rounded bg-[var(--hub-surface-soft)] px-1">/</code> 调本地技能，打{" "}
              <code className="rounded bg-[var(--hub-surface-soft)] px-1">@</code> 点名成员，或切换下方模式让主理人拆单并发干活。
            </p>

            {onlineCount === 0 ? (
              <button
                type="button"
                onClick={onOpenPower}
                className="mt-4 inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-medium text-white shadow-sm"
                style={{ background: "var(--hub-accent)" }}
              >
                <Zap size={13} />
                点击启动豆包 / WorkBuddy 电源
              </button>
            ) : (
              <div
                className="mt-3 inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px]"
                style={{ background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }}
              >
                <Sparkles size={12} />
                当前已有 {onlineCount} 位 AI 通电在线
              </div>
            )}

            <div className="mt-6 grid w-full max-w-2xl grid-cols-1 gap-3 text-left sm:grid-cols-3">
              {[
                {
                  mode: "chat" as const,
                  icon: Zap,
                  color: "var(--hub-accent)",
                  title: "自由并发直聊",
                  desc: "多 AI 同时并发回复，打 @ 精准点名，适合快速问思路与日常交流",
                },
                {
                  mode: "captain" as const,
                  icon: Crown,
                  color: "#D97706",
                  title: "主理人智能托管",
                  desc: "自动识别干活还是讨论：任务自动拆单防冲突，探讨自动多轮辩论并收口",
                },
                {
                  mode: "race" as const,
                  icon: Flag,
                  color: "#059669",
                  title: "免费双人赛马",
                  desc: "豆包与 WorkBuddy 在双沙箱各自实现，自动跑实测门禁并推荐赢家一键合并",
                },
              ].map((card) => {
                const Icon = card.icon;
                return (
                  <button
                    key={card.mode}
                    type="button"
                    onClick={() => onPickQuickMode(card.mode)}
                    className="rounded-2xl border p-3.5 transition-all hover:-translate-y-0.5 hover:border-[var(--hub-accent)]"
                    style={{
                      borderColor: "var(--hub-border)",
                      background: "var(--hub-surface)",
                      boxShadow: "var(--hub-shadow-card)",
                    }}
                  >
                    <Icon size={16} style={{ color: card.color }} />
                    <div className="mt-2 text-[13px] font-semibold">{card.title}</div>
                    <div className="mt-1 text-[11px] leading-relaxed" style={{ color: "var(--hub-text-muted)" }}>
                      {card.desc}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Chronological stream of Messages, Orchestration Cards & Horse Race Cards */}
        {timeline.map((entry) =>
          entry.kind === "orch" ? (
            <OrchestrationCard
              key={`orch-${entry.run.id}`}
              run={entry.run}
              agents={agents}
              artifacts={artifacts}
              onApprove={onApproveOrchestration}
              onRework={onReworkOrchestration}
              onStop={onStopOrchestration}
              onPreviewArtifact={onPreviewArtifact}
              onPickSuggestion={onPickSuggestion}
              onOpenReview={onOpenReview}
            />
          ) : entry.kind === "race" ? (
            <HorseRaceCard
              key={`race-${entry.race.id}`}
              race={entry.race}
              agents={agents}
              busy={raceBusyId === entry.race.id}
              onMergeWinner={onMergeRaceWinner}
              onDiscardAll={onDiscardRace}
              onStop={onStopRace}
              onOpenReview={onOpenReview}
            />
          ) : (
            <MessageBubble
              key={entry.msg.id}
              message={entry.msg}
              quotedMessage={entry.msg.quoteMessageId ? msgMap.get(entry.msg.quoteMessageId) : undefined}
              artifacts={artifacts.filter((a) => a.messageId === entry.msg.id)}
              agents={agents}
              isHall={Boolean(conversation?.isHall)}
              onQuote={onQuote}
              onPeerReview={onPeerReview}
              onRetry={onRetry}
              onHandoff={onHandoff}
              onRememberRule={onRememberRule}
              onSaveTodo={onSaveTodo}
              onSplitFromHere={onSplitFromHere}
              onBranchFromHere={onBranchFromHere}
              onStop={onStop}
              onPreviewArtifact={onPreviewArtifact}
              onHandToCaptain={onPickSuggestion}
            />
          )
        )}

        {typingAgents.length > 0 && (
          <div
            className="inline-flex w-fit items-center gap-2 rounded-full border px-3 py-1 text-[11px]"
            style={{
              borderColor: "var(--hub-border)",
              background: "var(--hub-surface)",
              color: "var(--hub-text-secondary)",
            }}
          >
            <span className="flex -space-x-1">
              {typingAgents.map((a) => (
                <span key={a.id} className="rounded-full ring-1 ring-[var(--hub-surface)]">
                  <AgentBrandIcon id={a.id} size={16} />
                </span>
              ))}
            </span>
            <span>{typingAgents.map((a) => a.name).join("、")} 正在输入</span>
            <span className="inline-flex gap-0.5">
              <span className="h-1 w-1 animate-bounce rounded-full bg-current" />
              <span className="h-1 w-1 animate-bounce rounded-full bg-current [animation-delay:120ms]" />
              <span className="h-1 w-1 animate-bounce rounded-full bg-current [animation-delay:240ms]" />
            </span>
          </div>
        )}

        <div ref={bottomRef} className="h-2" />
      </div>
    </div>
  );
}
