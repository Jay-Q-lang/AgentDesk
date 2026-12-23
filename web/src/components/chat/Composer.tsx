import { useEffect, useMemo, useRef, useState } from "react";
import {
  AtSign,
  ChevronDown,
  Crown,
  Maximize2,
  Minimize2,
  Paperclip,
  SendHorizontal,
  Slash,
  Square,
  X,
  Zap,
} from "lucide-react";
import type {
  AgentConfig,
  AgentId,
  Artifact,
  Message,
  ModelListResult,
  ModeratorStatus,
} from "../../../../server/types";
import type { LocalSkill } from "../../api/client";
import { ModelPickerPopover } from "../ModelPickerPopover";
import { AgentBrandIcon } from "../PowerPopover";
import { ArtifactFileIcon } from "./MessageBubble";
import { buildMentionOptions, MentionMenu, type MentionOption } from "./MentionMenu";
import { filterSlashItems, SlashMenu, type SlashItem } from "./SlashMenu";

export type ComposerMode = "chat" | "captain";

export function Composer({
  agents,
  modelsByAgent,
  skills,
  mode,
  onModeChange,
  captainId,
  captainModel,
  captainEffort,
  onChangeCaptain,
  sendShortcut,
  quoteMessage,
  onClearQuote,
  pendingUploads,
  onUploadFile,
  onRemoveUpload,
  activeSkill,
  onSelectSkill,
  moderatorStatus,
  onSend,
  onStartCaptain,
  onInterject,
  onStopModerator,
  onExecuteCommand,
  onLoadModels,
  onChangeModel,
  onToggleFavorite,
}: {
  agents: AgentConfig[];
  modelsByAgent: Partial<Record<AgentId, ModelListResult>>;
  skills: LocalSkill[];
  mode: ComposerMode;
  onModeChange: (m: ComposerMode) => void;
  captainId: AgentId;
  captainModel: string;
  captainEffort: string;
  onChangeCaptain: (agentId: AgentId, model?: string, effort?: string) => void;
  sendShortcut: "enter" | "ctrl_enter";
  quoteMessage: Message | null;
  onClearQuote: () => void;
  pendingUploads: Artifact[];
  onUploadFile: (file: File) => void;
  onRemoveUpload: (id: string) => void;
  activeSkill: LocalSkill | null;
  onSelectSkill: (skill: LocalSkill | null) => void;
  moderatorStatus: ModeratorStatus;
  onSend: (text: string) => Promise<void>;
  onStartCaptain: (goal: string) => Promise<void>;
  onInterject: (text: string, mode: "gentle" | "force") => Promise<void>;
  onStopModerator: () => void;
  onExecuteCommand: (cmdId: string, argText: string) => void;
  onLoadModels: (id: AgentId, refresh?: boolean) => Promise<void>;
  onChangeModel: (id: AgentId, model: string, effort?: string) => void;
  onToggleFavorite: (id: AgentId, modelId: string) => void;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [slashForced, setSlashForced] = useState(false);
  const [mentionForced, setMentionForced] = useState(false);
  const [menuIdx, setMenuIdx] = useState(0);
  const [expandedEditor, setExpandedEditor] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);

  const onlineAgents = agents.filter((a) => !a.locked && a.power === "on");
  const [pickerAgentId, setPickerAgentId] = useState<AgentId>("doubao");
  const activePickerAgent = onlineAgents.find((a) => a.id === pickerAgentId) ?? onlineAgents[0] ?? agents[0];
  const captainAgent = agents.find((a) => a.id === captainId) ?? onlineAgents[0] ?? agents[0];

  const areaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // Spacious auto-growing textarea (3 lines default, up to 260px!)
  useEffect(() => {
    const el = areaRef.current;
    if (!el || expandedEditor) return;
    el.style.height = "auto";
    el.style.height = `${Math.max(76, Math.min(el.scrollHeight, 260))}px`;
  }, [text, expandedEditor]);

  const slashMatch = useMemo(() => {
    if (slashForced) return text.startsWith("/") ? text : "/";
    if (/^\/[^\s]*$/.test(text)) return text;
    return null;
  }, [text, slashForced]);

  const mentionMatch = useMemo(() => {
    if (slashMatch !== null) return null;
    if (mentionForced) return "";
    const m = /(?:^|\s)@([^\s@]*)$/.exec(text);
    return m ? m[1] : null;
  }, [text, slashMatch, mentionForced]);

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
    setMentionForced(false);
    setText((prev) => (/@([^\s@]*)$/.test(prev) ? prev.replace(/@([^\s@]*)$/, opt.token) : `${prev}${prev && !prev.endsWith(" ") ? " " : ""}${opt.token}`));
    areaRef.current?.focus();
  };

  const submit = async (forceInterject = false) => {
    const trimmed = text.trim();
    if (!trimmed && pendingUploads.length === 0) return;
    if (sending) return;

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
    setMentionForced(false);
    setExpandedEditor(false);
    try {
      if (moderatorStatus.running) {
        await onInterject(trimmed, forceInterject ? "force" : "gentle");
      } else if (mode === "captain") {
        await onStartCaptain(trimmed);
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
        setMentionForced(false);
        setText((prev) => prev.replace(/@([^\s@]*)$/, ""));
        return;
      }
    }

    const isTouch = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
    if (!isTouch && e.key === "Enter") {
      if (sendShortcut === "ctrl_enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void submit(false);
      } else if (sendShortcut === "enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        void submit(false);
      }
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

  const placeholder = moderatorStatus.running
    ? "直接输入插话内容（发送=温和插话，点闪电=立即打断当前发言）..."
    : mode === "captain"
      ? "直接说出需求或议题：主理人会自动分辨干活还是讨论，分工并发或组织辩论并自动收口..."
      : "输入消息或长需求（打 / 呼出技能与命令，打 @ 点名在线 AI，支持粘贴截图）...";

  const composerCard = (
    <div
      className={`flex flex-col rounded-2xl border transition-shadow focus-within:ring-2 focus-within:ring-[var(--hub-accent-soft)] ${
        expandedEditor ? "h-full" : ""
      }`}
      style={{
        borderColor: moderatorStatus.running || mode !== "chat" ? "var(--hub-accent)" : "var(--hub-border)",
        background: "var(--hub-surface)",
        boxShadow: "var(--hub-shadow-card)",
      }}
    >
      {/* Upper Layer: Spacious multi-line editor + top-right expand toggle */}
      <div className={`relative flex ${expandedEditor ? "min-h-0 flex-1" : ""}`}>
        <textarea
          ref={areaRef}
          rows={expandedEditor ? 14 : 3}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            if (!e.target.value.startsWith("/")) setSlashForced(false);
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={placeholder}
          className={`w-full resize-none bg-transparent px-4 pt-3 pb-2 pr-24 text-[15px] leading-relaxed outline-none placeholder:text-[var(--hub-text-muted)] md:text-[14px] ${
            expandedEditor ? "h-full" : "min-h-[76px]"
          }`}
        />
        <button
          type="button"
          onClick={() => setExpandedEditor((v) => !v)}
          title={expandedEditor ? "收起编辑器" : "放大长文编辑"}
          className="absolute right-3 top-2.5 inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] transition-colors hover:bg-[var(--hub-surface-hover)]"
          style={{ borderColor: "var(--hub-border-subtle)", color: "var(--hub-text-muted)", background: "var(--hub-surface-soft)" }}
        >
          {expandedEditor ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
          <span className="hidden sm:inline">{expandedEditor ? "收起" : "放大编辑"}</span>
        </button>
      </div>

      {/* Lower Layer: Integrated Command Toolbar */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-t px-2.5 py-2"
        style={{ borderColor: "var(--hub-border-subtle)" }}
      >
        {/* Left: Attach + Slash + Mention + 3-Segment Mode Switcher */}
        <div className="flex flex-wrap items-center gap-1">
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
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={{ color: "var(--hub-text-secondary)" }}
            title="上传附件或截图"
          >
            <Paperclip size={14} />
            <span className="hidden sm:inline">附件</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setMentionForced(false);
              setSlashForced((v) => !v);
              areaRef.current?.focus();
            }}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={{
              color: slashForced || slashMatch !== null ? "var(--hub-accent)" : "var(--hub-text-secondary)",
              background: slashForced || slashMatch !== null ? "var(--hub-accent-soft)" : "transparent",
            }}
            title="命令与本地技能 (/)"
          >
            <Slash size={13} />
            <span className="hidden sm:inline">技能</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setSlashForced(false);
              setMentionForced((v) => !v);
              areaRef.current?.focus();
            }}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={{
              color: mentionForced || mentionMatch !== null ? "var(--hub-accent)" : "var(--hub-text-secondary)",
              background: mentionForced || mentionMatch !== null ? "var(--hub-accent-soft)" : "transparent",
            }}
            title="点名在线 AI 成员 (@)"
          >
            <AtSign size={13} />
            <span className="hidden sm:inline">成员</span>
          </button>

          <span className="mx-0.5 hidden h-4 w-px sm:inline-block" style={{ background: "var(--hub-border)" }} />

          {/* Clean 2-Segment Mode Switcher: Direct Concurrent vs Smart Captain */}
          <div className="inline-flex rounded-xl p-0.5 text-[11px]" style={{ background: "var(--hub-surface-soft)" }}>
            {(
              [
                ["chat", "自由并发", Zap],
                ["captain", "主理人托管", Crown],
              ] as const
            ).map(([k, label, Icon]) => {
              const on = mode === k;
              return (
                <button
                  key={k}
                  type="button"
                  onClick={() => onModeChange(k)}
                  className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition-all"
                  style={
                    on
                      ? { background: "var(--hub-accent)", color: "#fff", boxShadow: "0 1px 3px rgba(47,107,255,0.28)" }
                      : { color: "var(--hub-text-secondary)" }
                  }
                >
                  <Icon size={11} />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Right: Context-Aware Model Picker Pill (Captain model in Captain mode, Member model in Direct mode) + Send */}
        <div className="flex items-center gap-1.5">
          {mode === "captain" && captainAgent && onlineAgents.length > 0 ? (
            <div className="relative">
              <button
                type="button"
                onClick={() => setModelPickerOpen((v) => !v)}
                className="inline-flex max-w-[200px] items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[11px] font-medium transition-colors hover:bg-[var(--hub-surface-hover)]"
                style={{
                  borderColor: "rgba(245, 158, 11, 0.4)",
                  background: "rgba(245, 158, 11, 0.08)",
                  color: "var(--hub-text)",
                }}
              >
                <Crown size={12} className="shrink-0" style={{ color: "#D97706" }} />
                <span className="truncate">
                  {captainAgent.name} · {captainModel || captainAgent.model || "默认"}
                </span>
                <ChevronDown size={12} className="shrink-0" style={{ color: "var(--hub-text-muted)" }} />
              </button>
              <ModelPickerPopover
                open={modelPickerOpen}
                onClose={() => setModelPickerOpen(false)}
                agents={agents}
                activeAgentId={captainAgent.id}
                onSwitchAgent={(nextId) => onChangeCaptain(nextId, "", "")}
                modelsByAgent={modelsByAgent}
                onLoadModels={onLoadModels}
                onPickModel={(id, m, ef) => onChangeCaptain(id, m, ef ?? "")}
                onToggleFavorite={onToggleFavorite}
                selectedModelOverride={captainModel}
                selectedEffortOverride={captainEffort}
                defaultOptionLabel={`跟随 ${captainAgent.name} 成员当前模型`}
                headerNote="👑 主理人专属模型（可与同名群聊成员使用不同模型）"
                align="right"
                placement="above"
              />
            </div>
          ) : activePickerAgent && !activePickerAgent.locked && activePickerAgent.power === "on" ? (
            <div className="relative">
              <button
                type="button"
                onClick={() => setModelPickerOpen((v) => !v)}
                className="inline-flex max-w-[180px] items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[11px] font-medium transition-colors hover:bg-[var(--hub-surface-hover)]"
                style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)", color: "var(--hub-text)" }}
              >
                <AgentBrandIcon id={activePickerAgent.id} size={15} />
                <span className="truncate">
                  {activePickerAgent.name} · {activePickerAgent.model || "默认"}
                </span>
                <ChevronDown size={12} className="shrink-0" style={{ color: "var(--hub-text-muted)" }} />
              </button>
              <ModelPickerPopover
                open={modelPickerOpen}
                onClose={() => setModelPickerOpen(false)}
                agents={agents}
                activeAgentId={activePickerAgent.id}
                onSwitchAgent={setPickerAgentId}
                modelsByAgent={modelsByAgent}
                onLoadModels={onLoadModels}
                onPickModel={onChangeModel}
                onToggleFavorite={onToggleFavorite}
                align="right"
                placement="above"
              />
            </div>
          ) : null}

          {moderatorStatus.running && text.trim() && (
            <button
              type="button"
              disabled={sending}
              onClick={() => void submit(true)}
              className="inline-flex h-8 items-center gap-1 rounded-xl px-2.5 text-xs font-medium text-white disabled:opacity-45"
              style={{ background: "var(--hub-warn)" }}
            >
              <Zap size={12} />
              打断插话
            </button>
          )}

          <button
            type="button"
            disabled={sending || (!text.trim() && pendingUploads.length === 0)}
            onClick={() => void submit(false)}
            title={sendShortcut === "ctrl_enter" ? "Ctrl+Enter 发送" : "Enter 发送（Shift+Enter 换行）"}
            className="inline-flex h-8 items-center gap-1.5 rounded-xl px-3.5 text-xs font-medium text-white transition-opacity disabled:opacity-35"
            style={{ background: "var(--hub-accent)" }}
          >
            <SendHorizontal size={13} />
            <span className="hidden sm:inline">
              {moderatorStatus.running
                ? "温和插话"
                : mode === "captain"
                  ? "交给主理人"
                  : "发送"}
            </span>
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <>
      <div
        className="shrink-0 px-3 pt-1.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-6"
        style={{ background: "var(--hub-bg)" }}
      >
        <div className="relative mx-auto w-full max-w-4xl">
          {!expandedEditor && slashItems.length > 0 && (
            <SlashMenu items={slashItems} selectedIndex={menuIdx} onSelect={handlePickSlash} />
          )}
          {!expandedEditor && mentionOptions.length > 0 && (
            <MentionMenu options={mentionOptions} selectedIndex={menuIdx} onSelect={handlePickMention} />
          )}

          {moderatorStatus.running && (
            <div
              className="mb-1.5 flex items-center justify-between rounded-xl px-3 py-1.5 text-xs"
              style={{ background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }}
            >
              <span className="flex items-center gap-2 font-medium">
                <span className="h-2 w-2 animate-pulse rounded-full bg-current" />
                主理人正在主持讨论（第 {moderatorStatus.round} 轮）· 输入即可随时插话，聊透自动收口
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

          {!expandedEditor && composerCard}
        </div>
      </div>

      {/* Fullscreen Long-Prompt Editor Modal */}
      {expandedEditor && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
          onClick={() => setExpandedEditor(false)}
        >
          <div className="h-[75vh] w-full max-w-4xl" onClick={(e) => e.stopPropagation()}>
            {composerCard}
          </div>
        </div>
      )}
    </>
  );
}
