import { useEffect, useMemo, useRef, useState } from "react";
import { Paperclip, SendHorizontal, Slash, Square, X, Zap } from "lucide-react";
import type { AgentConfig, Artifact, Message, ModeratorStatus } from "../../../../server/types";
import type { LocalSkill } from "../../api/client";
import { ArtifactFileIcon } from "./MessageBubble";
import { buildMentionOptions, MentionMenu, type MentionOption } from "./MentionMenu";
import { filterSlashItems, SlashMenu, type SlashItem } from "./SlashMenu";

export function Composer({
  agents,
  skills,
  quoteMessage,
  onClearQuote,
  pendingUploads,
  onUploadFile,
  onRemoveUpload,
  activeSkill,
  onSelectSkill,
  moderatorStatus,
  onSend,
  onInterject,
  onStopModerator,
  onExecuteCommand,
}: {
  agents: AgentConfig[];
  skills: LocalSkill[];
  quoteMessage: Message | null;
  onClearQuote: () => void;
  pendingUploads: Artifact[];
  onUploadFile: (file: File) => void;
  onRemoveUpload: (id: string) => void;
  activeSkill: LocalSkill | null;
  onSelectSkill: (skill: LocalSkill | null) => void;
  moderatorStatus: ModeratorStatus;
  onSend: (text: string) => Promise<void>;
  onInterject: (text: string, mode: "gentle" | "force") => Promise<void>;
  onStopModerator: () => void;
  onExecuteCommand: (cmdId: string, argText: string) => void;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [slashForced, setSlashForced] = useState(false);
  const [menuIdx, setMenuIdx] = useState(0);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // Auto-grow textarea cleanly
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 150)}px`;
  }, [text]);

  // Detect active `/` or `@` trigger
  const slashMatch = useMemo(() => {
    if (slashForced) return text.startsWith("/") ? text : "/";
    if (/^\/[^\s]*$/.test(text)) return text;
    return null;
  }, [text, slashForced]);

  const mentionMatch = useMemo(() => {
    if (slashMatch !== null) return null;
    const m = /(?:^|\s)@([^\s@]*)$/.exec(text);
    return m ? m[1] : null;
  }, [text, slashMatch]);

  const slashItems = useMemo(
    () => (slashMatch !== null ? filterSlashItems(slashMatch, skills) : []),
    [slashMatch, skills]
  );
  const mentionOptions = useMemo(
    () => (mentionMatch !== null ? buildMentionOptions(mentionMatch, agents) : []),
    [mentionMatch, agents]
  );

  useEffect(() => {
    setMenuIdx(0);
  }, [slashMatch, mentionMatch]);

  const handlePickSlash = (item: SlashItem) => {
    setSlashForced(false);
    if (item.kind === "skill" && item.skill) {
      onSelectSkill(item.skill);
      setText("");
      areaRef.current?.focus();
      return;
    }
    if (item.id === "cmd:memory") {
      setText("/记忆 ");
      areaRef.current?.focus();
      return;
    }
    setText("");
    onExecuteCommand(item.id, "");
  };

  const handlePickMention = (opt: MentionOption) => {
    setText((prev) => prev.replace(/@([^\s@]*)$/, opt.token));
    areaRef.current?.focus();
  };

  const submit = async (forceInterject = false) => {
    const trimmed = text.trim();
    if (!trimmed && pendingUploads.length === 0) return;
    if (sending) return;

    // Handle inline slash commands like `/记忆 xxx`, `/ip`, `/互评`, `/话题 标题`
    if (trimmed.startsWith("/")) {
      const [cmd, ...rest] = trimmed.split(/\s+/);
      const arg = rest.join(" ").trim();
      const map: Record<string, string> = {
        "/主理人": "cmd:moderator",
        "/互评": "cmd:peer",
        "/话题": "cmd:topic",
        "/新枝": "cmd:branch",
        "/产物": "cmd:artifacts",
        "/模型": "cmd:model",
        "/记忆": "cmd:memory",
        "/ip": "cmd:ip",
      };
      if (map[cmd.toLowerCase()] || map[cmd]) {
        setText("");
        setSlashForced(false);
        onExecuteCommand(map[cmd.toLowerCase()] ?? map[cmd], arg);
        return;
      }
    }

    setSending(true);
    setSlashForced(false);
    try {
      if (moderatorStatus.running) {
        await onInterject(trimmed, forceInterject ? "force" : "gentle");
      } else {
        await onSend(trimmed);
      }
      setText("");
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (slashItems.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMenuIdx((i) => (i + 1) % slashItems.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMenuIdx((i) => (i - 1 + slashItems.length) % slashItems.length);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        handlePickSlash(slashItems[menuIdx] ?? slashItems[0]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSlashForced(false);
        if (text === "/") setText("");
        return;
      }
    }

    if (mentionOptions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMenuIdx((i) => (i + 1) % mentionOptions.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMenuIdx((i) => (i - 1 + mentionOptions.length) % mentionOptions.length);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        handlePickMention(mentionOptions[menuIdx] ?? mentionOptions[0]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setText((prev) => prev.replace(/@([^\s@]*)$/, ""));
        return;
      }
    }

    const isTouch = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !isTouch) {
      e.preventDefault();
      void submit(false);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    for (const item of items) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) onUploadFile(f);
      }
    }
  };

  return (
    <div
      className="shrink-0 px-3 pt-1.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-6"
      style={{ background: "var(--hub-bg)" }}
    >
      <div className="relative mx-auto w-full max-w-4xl">
        {/* Telegram-style popups above input (Desktop & Mobile unified!) */}
        {slashItems.length > 0 && (
          <SlashMenu items={slashItems} selectedIndex={menuIdx} onSelect={handlePickSlash} />
        )}
        {mentionOptions.length > 0 && (
          <MentionMenu options={mentionOptions} selectedIndex={menuIdx} onSelect={handlePickMention} />
        )}

        {/* Active Moderator status bar */}
        {moderatorStatus.running && (
          <div
            className="mb-1.5 flex items-center justify-between rounded-xl px-3 py-1.5 text-xs"
            style={{ background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }}
          >
            <span className="flex items-center gap-2 font-medium">
              <span className="h-2 w-2 animate-pulse rounded-full bg-current" />
              主理人自主讨论中（第 {moderatorStatus.round}/{moderatorStatus.maxRounds} 轮）· 输入即可随时插话
            </span>
            <button
              type="button"
              onClick={onStopModerator}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-semibold hover:bg-black/5"
              style={{ color: "var(--hub-danger)" }}
            >
              <Square size={10} fill="currentColor" />
              停止
            </button>
          </div>
        )}

        {/* Quote preview strip */}
        {quoteMessage && (
          <div
            className="mb-1.5 flex items-center justify-between gap-2 rounded-xl border px-3 py-1.5 text-xs"
            style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
          >
            <span className="truncate" style={{ color: "var(--hub-text-secondary)" }}>
              引用：{quoteMessage.content.slice(0, 90)}
            </span>
            <button type="button" onClick={onClearQuote} style={{ color: "var(--hub-text-muted)" }}>
              <X size={13} />
            </button>
          </div>
        )}

        {/* Active Skill badge + pending uploads */}
        {(activeSkill || pendingUploads.length > 0) && (
          <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
            {activeSkill && (
              <span
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium"
                style={{ background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }}
              >
                技能：/{activeSkill.name}
                <button type="button" onClick={() => onSelectSkill(null)}>
                  <X size={11} />
                </button>
              </span>
            )}
            {pendingUploads.map((up) => (
              <span
                key={up.id}
                className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px]"
                style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
              >
                <ArtifactFileIcon name={up.name} size={12} />
                <span className="max-w-[140px] truncate">{up.name}</span>
                <button type="button" onClick={() => onRemoveUpload(up.id)} style={{ color: "var(--hub-text-muted)" }}>
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}

        {/* Minimal Telegram-style capsule bar */}
        <div
          className="flex items-end gap-1.5 rounded-2xl border p-1.5 transition-shadow focus-within:ring-2 focus-within:ring-[var(--hub-accent-soft)]"
          style={{
            borderColor: moderatorStatus.running ? "var(--hub-accent)" : "var(--hub-border)",
            background: "var(--hub-surface)",
            boxShadow: "var(--hub-shadow-card)",
          }}
        >
          <input
            ref={fileRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              for (const f of Array.from(e.target.files ?? [])) onUploadFile(f);
              e.target.value = "";
            }}
          />
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            title="上传文件或截图"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={{ color: "var(--hub-text-secondary)" }}
          >
            <Paperclip size={16} />
          </button>

          <button
            type="button"
            onClick={() => {
              setSlashForced((v) => !v);
              if (!slashForced && !text) setText("/");
              areaRef.current?.focus();
            }}
            title="打开命令与本地技能菜单 (/)"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={{
              color: slashForced || slashMatch !== null ? "var(--hub-accent)" : "var(--hub-text-secondary)",
              background: slashForced || slashMatch !== null ? "var(--hub-accent-soft)" : "transparent",
            }}
          >
            <Slash size={15} />
          </button>

          <textarea
            ref={areaRef}
            rows={1}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              if (!e.target.value.startsWith("/")) setSlashForced(false);
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={
              moderatorStatus.running
                ? "直接输入插话内容（回车温和插话，点闪电立即打断）..."
                : "输入消息，打 / 呼出技能与命令，打 @ 点名在线 AI..."
            }
            className="max-h-36 min-h-9 min-w-0 flex-1 resize-none bg-transparent px-1 py-1.5 text-[15px] leading-6 outline-none placeholder:text-[var(--hub-text-muted)] md:text-sm"
          />

          {moderatorStatus.running && text.trim() && (
            <button
              type="button"
              disabled={sending}
              onClick={() => void submit(true)}
              title="立即中止当前发言 AI，按你的话改向继续"
              className="flex h-9 shrink-0 items-center gap-1 rounded-xl px-2.5 text-xs font-medium text-white transition-opacity disabled:opacity-45"
              style={{ background: "var(--hub-warn)" }}
            >
              <Zap size={13} />
              <span className="hidden sm:inline">打断插话</span>
            </button>
          )}

          <button
            type="button"
            disabled={sending || (!text.trim() && pendingUploads.length === 0)}
            onClick={() => void submit(false)}
            title={moderatorStatus.running ? "温和插话（当前 AI 说完后立即切入）" : "发送"}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-white transition-opacity disabled:opacity-35"
            style={{ background: "var(--hub-accent)" }}
          >
            <SendHorizontal size={15} />
          </button>
        </div>
      </div>
    </div>
  );
}
