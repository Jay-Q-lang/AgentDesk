import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, FileUp, FolderOpen, PanelRight, Zap } from "lucide-react";
import type {
  AgentConfig,
  Artifact,
  Conversation,
  DomesticAgentId,
  HorseRaceRun,
  Message,
} from "../../../../server/types";
import { AgentBrandIcon } from "../PowerPopover";
import { HorseRaceCard } from "./HorseRaceCard";
import { MessageBubble } from "./MessageBubble";

const FOREIGN_BRAIN_IDS = new Set(["claude", "chatgpt", "gemini", "grok"]);
const EMPTY_ARTIFACTS: Artifact[] = [];
const NEAR_BOTTOM_PX = 48;

export function ChatArea({
  conversation,
  messages,
  races,
  raceBusyId,
  artifacts,
  agents,
  bridgeConnected,
  onQuote,
  onRetry,
  onHandoff,
  onRememberRule,
  onFixVerifyGate,
  onStop,
  onPreviewArtifact,
  onOpenPower,
  onMergeRaceWinner,
  onDiscardRace,
  onStopRace,
  onOpenReview,
  onPickWorkDir,
  onTriggerUpload,
  onOpenWorkspace,
}: {
  conversation: Conversation | null;
  messages: Message[];
  races: HorseRaceRun[];
  raceBusyId?: string | null;
  artifacts: Artifact[];
  agents: AgentConfig[];
  bridgeConnected: boolean;
  onQuote: (msg: Message) => void;
  onRetry: (msg: Message) => void;
  onHandoff: (msg: Message, targetAgentId: DomesticAgentId) => void;
  onRememberRule: (msg: Message) => void;
  onFixVerifyGate: (msg: Message) => void;
  onStop: (msgId: string) => void;
  onPreviewArtifact: (art: Artifact) => void;
  onOpenPower: () => void;
  onMergeRaceWinner: (raceId: string, agentId?: DomesticAgentId) => void | Promise<void>;
  onDiscardRace: (raceId: string) => void | Promise<void>;
  onStopRace: (raceId: string) => void;
  onOpenReview?: (worktreeId?: string) => void;
  onPickWorkDir?: () => void;
  onTriggerUpload?: () => void;
  onOpenWorkspace?: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const programmaticScrollRef = useRef(false);
  const prevCountRef = useRef(0);
  const prevConvIdRef = useRef<string | undefined>(conversation?.id);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const primaryWorkerId: DomesticAgentId = conversation?.primaryWorker ?? "doubao";
  const primaryWorker = agents.find((a) => a.id === primaryWorkerId);
  const domesticOnlineCount = agents.filter((a) => a.group === "worker" && !a.locked && a.power === "on").length;

  const typingAgents = useMemo(() => {
    const ids = new Set(
      messages
        .filter((m) => m.role === "assistant" && m.agentId && (m.status === "running" || m.status === "queued"))
        .map((m) => m.agentId!)
    );
    return agents.filter((a) => ids.has(a.id));
  }, [messages, agents]);

  const isStreaming = typingAgents.length > 0;
  const isStreamingRef = useRef(isStreaming);
  isStreamingRef.current = isStreaming;

  const waitingDisconnectedForeign = useMemo(
    () => !bridgeConnected && typingAgents.some((a) => FOREIGN_BRAIN_IDS.has(a.id)),
    [bridgeConnected, typingAgents]
  );

  const scrollToBottom = useCallback((smooth: boolean) => {
    const el = scrollRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    if (smooth) {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      el.scrollTop = el.scrollHeight;
    }
    lastScrollTopRef.current = el.scrollTop;
    window.requestAnimationFrame(() => {
      if (scrollRef.current) lastScrollTopRef.current = scrollRef.current.scrollTop;
      programmaticScrollRef.current = false;
    });
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const scrolledUp = !programmaticScrollRef.current && el.scrollTop < lastScrollTopRef.current - 2;
    lastScrollTopRef.current = el.scrollTop;

    if (scrolledUp && distanceFromBottom > 24) {
      isNearBottomRef.current = false;
    } else if (distanceFromBottom <= NEAR_BOTTOM_PX) {
      isNearBottomRef.current = true;
    }

    const pillThreshold = isStreamingRef.current ? 56 : 160;
    const shouldShow = !isNearBottomRef.current && distanceFromBottom > pillThreshold;
    setShowScrollBottom((prev) => {
      if (distanceFromBottom <= NEAR_BOTTOM_PX) return false;
      if (shouldShow) return true;
      return prev;
    });
  }, []);

  const streamProgressKey = useMemo(() => {
    let total = 0;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m.status === "running" || m.status === "queued" || i === messages.length - 1) {
        total += m.content.length + (m.thinking?.length ?? 0) + m.steps.length * 8 + (m.verifyGate ? 1 : 0);
      }
      if (i < messages.length - 4 && m.status !== "running" && m.status !== "queued") break;
    }
    return total;
  }, [messages]);

  useEffect(() => {
    const convId = conversation?.id;
    const switchedConv = convId !== prevConvIdRef.current;
    if (switchedConv) {
      prevConvIdRef.current = convId;
      isNearBottomRef.current = true;
      setShowScrollBottom(false);
      prevCountRef.current = messages.length + races.length;
      scrollToBottom(false);
      return;
    }

    const totalCount = messages.length + races.length;
    const added = totalCount > prevCountRef.current;
    prevCountRef.current = totalCount;

    if (added && messages[messages.length - 1]?.role === "user") {
      isNearBottomRef.current = true;
      setShowScrollBottom(false);
      scrollToBottom(true);
      return;
    }

    if (isNearBottomRef.current) {
      scrollToBottom(false);
    } else if (isStreamingRef.current) {
      const el = scrollRef.current;
      if (el && el.scrollHeight - el.scrollTop - el.clientHeight > 56) {
        setShowScrollBottom(true);
      }
    }
  }, [conversation?.id, messages.length, races.length, streamProgressKey, scrollToBottom]);

  const msgMap = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);

  const artifactsByMessageId = useMemo(() => {
    const map = new Map<string, Artifact[]>();
    for (const art of artifacts) {
      if (!art.messageId) continue;
      const list = map.get(art.messageId);
      if (list) list.push(art);
      else map.set(art.messageId, [art]);
    }
    return map;
  }, [artifacts]);

  const timeline = useMemo(() => {
    const items: Array<
      | { kind: "msg"; at: string; msg: Message }
      | { kind: "race"; at: string; race: HorseRaceRun }
    > = [
      ...messages.map((msg) => ({ kind: "msg" as const, at: msg.createdAt, msg })),
      ...races.map((race) => ({ kind: "race" as const, at: race.createdAt, race })),
    ];
    return items.sort((a, b) => a.at.localeCompare(b.at));
  }, [messages, races]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto px-3 py-4 md:px-6">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-4">
        {/* Sculpted Liquid Glass Empty-State Welcome Hero */}
        {timeline.length === 0 && (
          <div className="my-10 flex flex-col items-center text-center">
            <div
              className="mb-4 flex h-14 w-14 items-center justify-center rounded-[20px] p-1.5"
              style={{
                background: "var(--hub-surface)",
                border: "1px solid var(--hub-border)",
                boxShadow:
                  "0 14px 32px -8px rgba(var(--hub-accent-rgb), 0.28), inset 0 1px 0 var(--hub-glass-highlight)",
              }}
            >
              <img src="/brands/hub-icon.svg" alt="" className="h-11 w-11 rounded-[14px]" />
            </div>
            <h2 className="text-[20px] font-semibold tracking-tight">
              {conversation?.title ?? "AgentDesk 工作台"}
            </h2>
            <p className="mt-2 max-w-md text-[12.5px] leading-relaxed" style={{ color: "var(--hub-text-secondary)" }}>
              默认 1v1 交给主力干将直出干活，执行中途可随时插话微调；需要深度思路时点下方「💡 问外脑」按需咨询。
            </p>

            {domesticOnlineCount === 0 ? (
              <button
                type="button"
                onClick={onOpenPower}
                className="hub-btn-primary mt-4 inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-semibold"
              >
                <Zap size={13} />
                点击启动豆包 / WorkBuddy 电源
              </button>
            ) : (
              <div
                className="hub-glass-card mt-4 inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-[11.5px] font-medium"
                style={{ color: "var(--hub-text-secondary)" }}
              >
                <span
                  className="h-2 w-2 rounded-full"
                  style={{ background: "var(--hub-emerald)", boxShadow: "0 0 8px rgba(16,185,129,0.65)" }}
                />
                <span>
                  当前主力干将：<strong style={{ color: "var(--hub-text)" }}>{primaryWorker?.name ?? primaryWorkerId}</strong>
                  {primaryWorker?.model ? ` · ${primaryWorker.model}` : ""}
                </span>
              </div>
            )}

            <div className="mt-7 grid w-full max-w-2xl grid-cols-1 gap-3.5 text-left sm:grid-cols-3">
              <button
                type="button"
                onClick={() => onPickWorkDir?.()}
                className="hub-glass-card-interactive rounded-2xl p-4"
              >
                <div
                  className="inline-flex h-9 w-9 items-center justify-center rounded-xl"
                  style={{ background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }}
                >
                  <FolderOpen size={17} />
                </div>
                <div className="mt-3 text-[13.5px] font-semibold">绑定项目文件夹</div>
                <div className="mt-1 text-[11.5px] leading-relaxed" style={{ color: "var(--hub-text-muted)" }}>
                  按提问关键词智能切片代码与文档，自动注入项目规则与验证门禁
                </div>
              </button>

              <button
                type="button"
                onClick={() => onTriggerUpload?.()}
                className="hub-glass-card-interactive rounded-2xl p-4"
              >
                <div
                  className="inline-flex h-9 w-9 items-center justify-center rounded-xl"
                  style={{ background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }}
                >
                  <FileUp size={17} />
                </div>
                <div className="mt-3 text-[13.5px] font-semibold">拖入 Office / PDF 资料</div>
                <div className="mt-1 text-[11.5px] leading-relaxed" style={{ color: "var(--hub-text-muted)" }}>
                  上传 .docx / .pptx / .xlsx / .pdf 零额度本地解析，干将和外脑直读
                </div>
              </button>

              <button
                type="button"
                onClick={() => onOpenWorkspace?.()}
                className="hub-glass-card-interactive rounded-2xl p-4"
              >
                <div
                  className="inline-flex h-9 w-9 items-center justify-center rounded-xl"
                  style={{ background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }}
                >
                  <PanelRight size={17} />
                </div>
                <div className="mt-3 text-[13.5px] font-semibold">右侧看文件、Diff 与终端</div>
                <div className="mt-1 text-[11.5px] leading-relaxed" style={{ color: "var(--hub-text-muted)" }}>
                  在线预览 Word/PPT/表格，红绿逐行批注代码改动，实时流式跑 dev 服务
                </div>
              </button>
            </div>
          </div>
        )}

        {/* Chronological stream of Messages & Horse Race Cards */}
        {timeline.map((entry) =>
          entry.kind === "race" ? (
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
              artifacts={artifactsByMessageId.get(entry.msg.id) ?? EMPTY_ARTIFACTS}
              agents={agents}
              primaryWorkerId={primaryWorkerId}
              bridgeDisconnected={!bridgeConnected}
              onQuote={onQuote}
              onRetry={onRetry}
              onHandoff={onHandoff}
              onRememberRule={onRememberRule}
              onFixVerifyGate={onFixVerifyGate}
              onStop={onStop}
              onPreviewArtifact={onPreviewArtifact}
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
            <span>
              {waitingDisconnectedForeign
                ? "扩展桥重连中，正尝试同步网页回复…"
                : `${typingAgents.map((a) => a.name).join("、")} 正在执行`}
            </span>
            <span className="inline-flex gap-0.5">
              <span className="h-1 w-1 animate-bounce rounded-full bg-current" />
              <span className="h-1 w-1 animate-bounce rounded-full bg-current [animation-delay:120ms]" />
              <span className="h-1 w-1 animate-bounce rounded-full bg-current [animation-delay:240ms]" />
            </span>
          </div>
        )}

        <div className="h-2" />
      </div>
      </div>

      {showScrollBottom && (
        <button
          type="button"
          onClick={() => {
            isNearBottomRef.current = true;
            setShowScrollBottom(false);
            scrollToBottom(true);
          }}
          className="hub-glass-popover absolute bottom-3 left-1/2 z-20 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full px-3 py-1.5 text-[11.5px] font-medium transition-transform hover:scale-[1.02] active:scale-[0.98]"
          style={{ color: "var(--hub-text)" }}
          title="回到底部查看最新输出"
        >
          {isStreaming && (
            <span
              className="h-2 w-2 animate-pulse rounded-full"
              style={{ background: "var(--hub-accent)" }}
            />
          )}
          <ArrowDown size={13} style={{ color: "var(--hub-accent)" }} />
          <span>{isStreaming ? "正在输出 · 回到底部" : "回到底部"}</span>
        </button>
      )}
    </div>
  );
}
