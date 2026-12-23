import { useEffect, useRef } from "react";
import { GitBranch, Sparkles, Zap } from "lucide-react";
import type { AgentConfig, Artifact, Conversation, Message } from "../../../../server/types";
import { MessageBubble } from "./MessageBubble";

export function ChatArea({
  conversation,
  messages,
  artifacts,
  agents,
  onQuote,
  onPeerReview,
  onSplitFromHere,
  onBranchFromHere,
  onStop,
  onPreviewArtifact,
  onOpenPower,
  onJumpToConversation,
}: {
  conversation: Conversation | null;
  messages: Message[];
  artifacts: Artifact[];
  agents: AgentConfig[];
  onQuote: (msg: Message) => void;
  onPeerReview: (msg: Message) => void;
  onSplitFromHere: (msg: Message) => void;
  onBranchFromHere: (msg: Message) => void;
  onStop: (msgId: string) => void;
  onPreviewArtifact: (art: Artifact) => void;
  onOpenPower: () => void;
  onJumpToConversation: (id: string) => void;
}) {
  const bottomRef = useRef<HTMLDivElement>(null);
  const onlineCount = agents.filter((a) => !a.locked && a.power === "on").length;

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, messages[messages.length - 1]?.content.length]);

  const msgMap = new Map(messages.map((m) => [m.id, m]));

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-3 py-4 md:px-6">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-4">
        {/* Branch heritage summary card */}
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

        {/* Empty state */}
        {messages.length === 0 && (
          <div className="my-12 flex flex-col items-center text-center">
            <img src="/brands/hub-icon.svg" alt="" className="mb-3 h-12 w-12 rounded-2xl shadow-sm" />
            <h2 className="text-base font-semibold">
              {conversation?.isHall ? "日常协作大厅" : conversation?.title ?? "新话题"}
            </h2>
            <p className="mt-1 max-w-md text-xs leading-relaxed" style={{ color: "var(--hub-text-muted)" }}>
              输入 <code className="rounded bg-[var(--hub-surface-soft)] px-1">@</code> 点名在线 AI，输入{" "}
              <code className="rounded bg-[var(--hub-surface-soft)] px-1">/</code> 唤出快捷命令与本地技能，或点击顶部「主理人」让 AI 自主多轮讨论。
            </p>
            {onlineCount === 0 ? (
              <button
                type="button"
                onClick={onOpenPower}
                className="mt-4 inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-medium text-white shadow-sm"
                style={{ background: "var(--hub-accent)" }}
              >
                <Zap size={13} />
                先点此启动豆包 / WorkBuddy
              </button>
            ) : (
              <div
                className="mt-3 inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px]"
                style={{ background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }}
              >
                <Sparkles size={12} />
                当前已有 {onlineCount} 位 AI 在线就绪
              </div>
            )}
          </div>
        )}

        {/* Messages */}
        {messages.map((msg) => {
          const msgArts = artifacts.filter((a) => a.messageId === msg.id);
          return (
            <MessageBubble
              key={msg.id}
              message={msg}
              quotedMessage={msg.quoteMessageId ? msgMap.get(msg.quoteMessageId) : undefined}
              artifacts={msgArts}
              agents={agents}
              isHall={Boolean(conversation?.isHall)}
              onQuote={onQuote}
              onPeerReview={onPeerReview}
              onSplitFromHere={onSplitFromHere}
              onBranchFromHere={onBranchFromHere}
              onStop={onStop}
              onPreviewArtifact={onPreviewArtifact}
            />
          );
        })}

        <div ref={bottomRef} className="h-2" />
      </div>
    </div>
  );
}
