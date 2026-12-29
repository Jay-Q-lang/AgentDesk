import { useEffect, useMemo, useRef } from "react";
import { FileUp, FolderOpen, PanelRight, Sparkles, Zap } from "lucide-react";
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
  const bottomRef = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);
  const prevCountRef = useRef(0);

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

  const waitingDisconnectedForeign = useMemo(
    () => !bridgeConnected && typingAgents.some((a) => FOREIGN_BRAIN_IDS.has(a.id)),
    [bridgeConnected, typingAgents]
  );

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    isNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
  };

  useEffect(() => {
    const totalCount = messages.length + races.length;
    const added = totalCount > prevCountRef.current;
    prevCountRef.current = totalCount;
    if (isNearBottomRef.current || (added && messages[messages.length - 1]?.role === "user")) {
      bottomRef.current?.scrollIntoView({ behavior: added ? "smooth" : "auto", block: "end" });
    }
  }, [messages.length, races.length, messages[messages.length - 1]?.content.length]);

  const msgMap = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);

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
              artifacts={artifacts.filter((a) => a.messageId === entry.msg.id)}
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

        <div ref={bottomRef} className="h-2" />
      </div>
    </div>
  );
}
