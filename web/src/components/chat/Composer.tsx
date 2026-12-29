import { useEffect, useMemo, useRef, useState } from "react";
import {
  AtSign,
  CheckCircle2,
  ChevronDown,
  Crown,
  Flag,
  Loader2,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Paperclip,
  RotateCcw,
  SendHorizontal,
  Slash,
  Sparkles,
  Square,
  Wand2,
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
  PolishMode,
} from "../../../../server/types";
import { api, type LocalSkill } from "../../api/client";
import { useVoiceInput } from "../../hooks/useVoiceInput";
import { ModelPickerPopover } from "../ModelPickerPopover";
import { AgentBrandIcon } from "../PowerPopover";
import { AttachmentChip } from "./AttachmentChip";
import { buildMentionOptions, MentionMenu, type MentionOption } from "./MentionMenu";
import { filterSlashItems, SlashMenu, type SlashItem } from "./SlashMenu";

export type ComposerMode = "chat" | "captain" | "race";

export interface UploadingFile {
  tempId: string;
  name: string;
  previewUrl?: string;
  isImage: boolean;
  size: number;
}

export function Composer({
  agents,
  modelsByAgent,
  skills,
  mode,
  onModeChange,
  sendShortcut,
  polishEngine,
  polishMode,
  onChangePolishPrefs,
  onToast,
  quoteMessage,
  onClearQuote,
  pendingUploads,
  uploadingFiles = [],
  onUploadFile,
  onRemoveUpload,
  onPreviewArtifact,
  activeSkill,
  onSelectSkill,
  moderatorStatus,
  onSend,
  onStartCaptain,
  onStartRace,
  onInterject,
  onConcludeModerator,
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
  sendShortcut: "enter" | "ctrl_enter";
  polishEngine: AgentId;
  polishMode: PolishMode;
  onChangePolishPrefs: (patch: { polishEngine?: AgentId; polishMode?: PolishMode }) => void;
  onToast: (msg: string) => void;
  quoteMessage: Message | null;
  onClearQuote: () => void;
  pendingUploads: Artifact[];
  uploadingFiles?: UploadingFile[];
  onUploadFile: (file: File) => void;
  onRemoveUpload: (id: string) => void;
  onPreviewArtifact: (art: Artifact) => void;
  activeSkill: LocalSkill | null;
  onSelectSkill: (skill: LocalSkill | null) => void;
  moderatorStatus: ModeratorStatus;
  onSend: (text: string) => Promise<void>;
  onStartCaptain: (goal: string) => Promise<void>;
  onStartRace: (goal: string) => Promise<void>;
  onInterject: (text: string, mode: "gentle" | "force") => Promise<void>;
  onConcludeModerator: () => void;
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
  const [polishing, setPolishing] = useState(false);
  const [polishMenuOpen, setPolishMenuOpen] = useState(false);
  const [prePolishText, setPrePolishText] = useState<string | null>(null);

  const onlineAgents = agents.filter((a) => !a.locked && a.power === "on");
  const [pickerAgentId, setPickerAgentId] = useState<AgentId>("doubao");
  const activePickerAgent = onlineAgents.find((a) => a.id === pickerAgentId) ?? onlineAgents[0] ?? agents[0];

  const areaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const submitRef = useRef<(forceInterject?: boolean, overrideText?: string) => Promise<void>>(async () => {});

  const voice = useVoiceInput({
    currentText: text,
    onChangeText: (next) => {
      setText(next);
      if (!next.startsWith("/")) setSlashForced(false);
    },
    onSpeechDone: (finalText) => {
      // Auto-polish dictated speech in place so user can inspect & tweak before sending
      void polishRef.current("clean", undefined, finalText);
    },
    onAutoSend: (finalText, { autoPolish: shouldPolish }) => {
      if (shouldPolish) {
        void polishRef.current("clean", undefined, finalText).then((polished) => {
          void submitRef.current(false, polished ?? finalText);
        });
      } else {
        void submitRef.current(false, finalText);
      }
    },
    disabled: sending,
  });

  // Compact auto-growing textarea (1 crisp line by default, grows smoothly up to 168px)
  useEffect(() => {
    const el = areaRef.current;
    if (!el || expandedEditor) return;
    el.style.height = "auto";
    el.style.height = `${Math.max(38, Math.min(el.scrollHeight, 168))}px`;
  }, [text, expandedEditor]);

  const slashMatch = useMemo(() => {
    if (slashForced) {
      if (text.startsWith("/") && filterSlashItems(text, skills).length > 0) return text;
      return "/";
    }
    if (/^\/[^\s]*$/.test(text)) return text;
    return null;
  }, [text, slashForced, skills]);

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

  const handlePolish = async (
    overrideMode?: PolishMode,
    overrideEngine?: AgentId,
    overrideRawText?: string
  ): Promise<string | null> => {
    voice.stop({ triggerPolish: false });
    const sourceText = overrideRawText ?? text;
    const raw = sourceText.trim();
    if (!raw || polishing || sending) return null;
    const targetMode = overrideMode ?? polishMode;
    const targetEngine = overrideEngine ?? polishEngine;
    setPolishing(true);
    setPolishMenuOpen(false);
    try {
      const res = await api.polish({ text: raw, mode: targetMode, engine: targetEngine });
      setPrePolishText(sourceText);
      setText(res.polished);
      const engineName = agents.find((a) => a.id === res.engine)?.name ?? res.engine;
      const secs = (res.durationMs / 1000).toFixed(1);
      const speedHint =
        res.engine === "doubao" && res.durationMs >= 10_000
          ? " · 嫌慢可点 ▾ 切 WorkBuddy ⚡热池（仅需 3~4s）"
          : "";
      onToast(`✨ 已由 ${engineName} 完成${targetMode === "expand" ? "需求整理" : "语言润色"}（${secs}s）${speedHint}`);
      areaRef.current?.focus();
      return res.polished;
    } catch (err) {
      onToast(err instanceof Error ? err.message : "AI 润色失败");
      return null;
    } finally {
      setPolishing(false);
    }
  };
  const polishRef = useRef(handlePolish);
  polishRef.current = handlePolish;

  // Global Alt+P shortcut + Escape / click-outside dismissal for composer popovers
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        void polishRef.current();
        return;
      }
      if (e.key === "Escape") {
        if (polishMenuOpen || slashForced || mentionForced || modelPickerOpen) {
          setPolishMenuOpen(false);
          setSlashForced(false);
          setMentionForced(false);
          setModelPickerOpen(false);
        }
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-hub-popover]")) return;
      if (wrapRef.current && target && !wrapRef.current.contains(target)) {
        setPolishMenuOpen(false);
        setSlashForced(false);
        setMentionForced(false);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onMouseDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onMouseDown);
    };
  }, [polishMenuOpen, slashForced, mentionForced, modelPickerOpen]);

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
    if (item.id === "cmd:todo") {
      setText("/待办 ");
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

  const submit = async (forceInterject = false, overrideText?: string) => {
    voice.stop({ triggerPolish: false });
    const trimmed = (overrideText ?? text).trim();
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
        "/待办": "cmd:todo",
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
      } else if (mode === "race") {
        await onStartRace(trimmed);
      } else {
        await onSend(trimmed);
      }
      setText("");
      setPrePolishText(null);
    } catch {
      // Error toast already surfaced by caller; preserve user's draft text
    } finally {
      setSending(false);
    }
  };
  submitRef.current = submit;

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

  const placeholder = voice.listening
    ? "正在听你说话…"
    : moderatorStatus.running
      ? "随时输入插话…"
      : mode === "captain"
        ? "把目标交给主理人…"
        : mode === "race"
          ? "输入需求，让豆包和 WorkBuddy 在双沙箱同时赛马并自动实测打分…"
          : "说点什么…（/ 技能 · @ 点名）";

  const hasAttachments = Boolean(activeSkill) || uploadingFiles.length > 0 || pendingUploads.length > 0;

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
      {/* Inline Attachment & Active Skill Strip INSIDE card top (instant 0ms visibility on mobile & desktop!) */}
      {hasAttachments && (
        <div
          className="flex flex-wrap items-center gap-1.5 border-b px-3 py-2"
          style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-surface-soft)" }}
        >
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
          {uploadingFiles.map((item) => (
            <span
              key={item.tempId}
              className="inline-flex max-w-[210px] items-center gap-1.5 rounded-xl border px-2 py-1 text-[11px]"
              style={{
                borderColor: "var(--hub-accent)",
                background: "var(--hub-surface)",
                color: "var(--hub-text-secondary)",
              }}
            >
              {item.previewUrl ? (
                <img src={item.previewUrl} alt={item.name} className="h-4 w-4 shrink-0 rounded object-cover opacity-75" />
              ) : (
                <Loader2 size={12} className="shrink-0 animate-spin" style={{ color: "var(--hub-accent)" }} />
              )}
              <span className="truncate font-medium">{item.name}</span>
              <span className="inline-flex shrink-0 items-center gap-0.5 text-[10px]" style={{ color: "var(--hub-accent)" }}>
                {item.previewUrl && <Loader2 size={10} className="animate-spin" />}
                上传中
              </span>
            </span>
          ))}
          {pendingUploads.map((up) => (
            <AttachmentChip
              key={up.id}
              artifact={up}
              variant="composer"
              onPreview={onPreviewArtifact}
              onRemove={onRemoveUpload}
            />
          ))}
        </div>
      )}

      {/* Upper Layer: Compact auto-growing editor + top-right expand toggle */}
      <div className={`relative flex ${expandedEditor ? "min-h-0 flex-1" : ""}`}>
        <textarea
          ref={areaRef}
          rows={expandedEditor ? 14 : 1}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            if (prePolishText !== null) setPrePolishText(null);
            if (!e.target.value.startsWith("/")) setSlashForced(false);
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={placeholder}
          className={`w-full resize-none bg-transparent px-3.5 pt-2 pb-1.5 pr-11 text-[15px] leading-snug outline-none placeholder:text-[var(--hub-text-muted)] sm:pr-20 md:text-[14px] ${
            expandedEditor ? "h-full" : "min-h-[38px]"
          }`}
        />
        <button
          type="button"
          onClick={() => {
            setSlashForced(false);
            setMentionForced(false);
            setPolishMenuOpen(false);
            setExpandedEditor((v) => !v);
          }}
          title={expandedEditor ? "收起编辑器" : "放大长文编辑"}
          className="absolute right-2 top-1.5 inline-flex items-center gap-1 rounded-lg border px-1.5 py-1 text-[11px] transition-colors hover:bg-[var(--hub-surface-hover)]"
          style={{ borderColor: "var(--hub-border-subtle)", color: "var(--hub-text-muted)", background: "var(--hub-surface-soft)" }}
        >
          {expandedEditor ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
          <span className="hidden sm:inline">{expandedEditor ? "收起" : "放大"}</span>
        </button>
      </div>

      {/* Lower Layer: Container-aware Command Toolbar (single row on >=620px box, cleanly wraps when right preview narrows chat) */}
      <div
        className="flex flex-wrap items-center justify-between gap-1 border-t px-2 py-1.5 @[620px]:flex-nowrap"
        style={{ borderColor: "var(--hub-border-subtle)" }}
      >
        {/* Left: Attach + Slash + Mention + Mode Switcher */}
        <div className="flex min-w-0 items-center gap-0.5 sm:gap-1">
          <input
            ref={fileRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              for (const f of files) onUploadFile(f);
              window.setTimeout(() => {
                if (fileRef.current) fileRef.current.value = "";
              }, 0);
            }}
          />
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg px-1.5 py-1.5 text-xs transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={{ color: "var(--hub-text-secondary)" }}
            title="上传附件或截图"
          >
            <Paperclip size={14} />
            <span className="hidden lg:inline">附件</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setMentionForced(false);
              setPolishMenuOpen(false);
              setSlashForced((v) => !v);
              areaRef.current?.focus();
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg px-1.5 py-1.5 text-xs transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={{
              color: slashForced || slashMatch !== null ? "var(--hub-accent)" : "var(--hub-text-secondary)",
              background: slashForced || slashMatch !== null ? "var(--hub-accent-soft)" : "transparent",
            }}
            title="命令与本地技能 (/)"
          >
            <Slash size={13} />
            <span className="hidden lg:inline">技能</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setSlashForced(false);
              setPolishMenuOpen(false);
              setMentionForced((v) => !v);
              areaRef.current?.focus();
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg px-1.5 py-1.5 text-xs transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={{
              color: mentionForced || mentionMatch !== null ? "var(--hub-accent)" : "var(--hub-text-secondary)",
              background: mentionForced || mentionMatch !== null ? "var(--hub-accent-soft)" : "transparent",
            }}
            title="点名在线 AI 成员 (@)"
          >
            <AtSign size={13} />
            <span className="hidden lg:inline">成员</span>
          </button>

          <span className="mx-0.5 hidden h-4 w-px sm:inline-block" style={{ background: "var(--hub-border)" }} />

          {/* Compact Single-Row 3-Segment Mode Switcher */}
          <div className="inline-flex shrink-0 rounded-xl p-0.5 text-[11px]" style={{ background: "var(--hub-surface-soft)" }}>
            {(
              [
                ["chat", "直聊", Zap, "自由并发直聊：多 AI 同时回复或 @点名"],
                ["captain", "主理人", Crown, "主理人智能托管：自动拆单省额度执行与验收"],
                ["race", "赛马", Flag, "双人赛马：豆包 + WorkBuddy 双沙箱同时写并实测打分"],
              ] as const
            ).map(([k, label, Icon, tip]) => {
              const on = mode === k;
              const activeBg = k === "race" ? "#059669" : "var(--hub-accent)";
              const activeShadow =
                k === "race" ? "0 1px 3px rgba(5,150,105,0.28)" : "0 1px 3px rgba(47,107,255,0.28)";
              return (
                <button
                  key={k}
                  type="button"
                  onClick={() => onModeChange(k)}
                  title={tip}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1 font-medium transition-all"
                  style={
                    on
                      ? { background: activeBg, color: "#fff", boxShadow: activeShadow }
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

        {/* Right: Member Model Picker Pill + Polish + Voice + Send (always single-row, fixed compact width) */}
        <div className="flex shrink-0 items-center gap-1">
          {activePickerAgent && !activePickerAgent.locked && activePickerAgent.power === "on" && (
            <div className="relative">
              <button
                type="button"
                onClick={() => setModelPickerOpen((v) => !v)}
                title="切换普通聊天 / 干活成员的模型"
                className="inline-flex max-w-[132px] items-center gap-1 rounded-xl border px-2 py-1.5 text-[11px] font-medium transition-colors hover:bg-[var(--hub-surface-hover)]"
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
          )}

          {moderatorStatus.running && (text.trim() || pendingUploads.length > 0) && (
            <button
              type="button"
              disabled={sending}
              onClick={() => void submit(true)}
              title="立即打断当前发言并插话"
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-xl px-2 text-xs font-medium text-white disabled:opacity-45"
              style={{ background: "var(--hub-warn)" }}
            >
              <Zap size={12} />
              打断
            </button>
          )}

          {prePolishText !== null && (
            <button
              type="button"
              onClick={() => {
                setText(prePolishText);
                setPrePolishText(null);
                areaRef.current?.focus();
              }}
              title="还原润色前的原文"
              className="inline-flex h-8 items-center gap-1 rounded-xl border px-2 text-[11px] font-medium transition-colors hover:bg-[var(--hub-surface-hover)]"
              style={{
                borderColor: "var(--hub-border)",
                background: "var(--hub-surface-soft)",
                color: "var(--hub-text-secondary)",
              }}
            >
              <RotateCcw size={11} />
              <span className="hidden sm:inline">还原原文</span>
            </button>
          )}

          {/* AI Polish Split Button (Doubao default + WorkBuddy warm fast / online AIs) */}
          <div className="relative inline-flex items-center">
            <button
              type="button"
              disabled={sending || polishing || !text.trim()}
              onClick={() => void handlePolish()}
              title={`使用 ${agents.find((a) => a.id === polishEngine)?.name ?? polishEngine} ${polishMode === "expand" ? "整理扩写需求" : "轻量语言润色"} (Alt+P)`}
              className="inline-flex h-8 items-center gap-1 rounded-l-xl border border-r-0 px-2.5 text-xs font-medium transition-all hover:bg-[var(--hub-surface-hover)] disabled:opacity-40"
              style={{
                borderColor: polishing ? "#D97706" : "var(--hub-border)",
                background: polishing ? "rgba(245, 158, 11, 0.14)" : "var(--hub-surface-soft)",
                color: polishing ? "#B45309" : "var(--hub-text-secondary)",
              }}
            >
              {polishing ? <Loader2 size={13} className="animate-spin" /> : polishMode === "expand" ? <Wand2 size={13} style={{ color: "#D97706" }} /> : <Sparkles size={13} style={{ color: "#D97706" }} />}
              <span className="hidden sm:inline">{polishing ? "润色中…" : polishMode === "expand" ? "理需求" : "润色"}</span>
            </button>
            <button
              type="button"
              disabled={sending || polishing}
              onClick={() => setPolishMenuOpen((v) => !v)}
              title="切换润色模式与 AI 引擎（豆包默认 / WorkBuddy 热池极速）"
              className="inline-flex h-8 items-center rounded-r-xl border px-1.5 transition-colors hover:bg-[var(--hub-surface-hover)] disabled:opacity-40"
              style={{
                borderColor: polishMenuOpen ? "#D97706" : "var(--hub-border)",
                background: polishMenuOpen ? "rgba(245, 158, 11, 0.12)" : "var(--hub-surface-soft)",
                color: "var(--hub-text-muted)",
              }}
            >
              <ChevronDown size={11} />
            </button>

            {polishMenuOpen && (
              <div
                className="absolute right-0 bottom-full z-40 mb-2 w-60 rounded-2xl border p-2.5 text-xs"
                style={{
                  borderColor: "var(--hub-border)",
                  background: "var(--hub-surface)",
                  boxShadow: "var(--hub-shadow-popover)",
                }}
              >
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-[11px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
                    润色模式（Alt+P）
                  </span>
                  <button type="button" onClick={() => setPolishMenuOpen(false)} style={{ color: "var(--hub-text-muted)" }}>
                    <X size={12} />
                  </button>
                </div>
                <div className="space-y-1">
                  {(
                    [
                      ["clean", "✨ 轻润色纠错", "修语音同音错字与标点，保留原语气和 @点名"],
                      ["expand", "🪄 扩写清晰需求", "把零散口述理成目标/现状/期望结构"],
                    ] as const
                  ).map(([m, label, desc]) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => {
                        onChangePolishPrefs({ polishMode: m });
                        if (text.trim()) void handlePolish(m, polishEngine);
                        else setPolishMenuOpen(false);
                      }}
                      className="w-full rounded-xl border px-2.5 py-1.5 text-left transition-colors"
                      style={
                        polishMode === m
                          ? { borderColor: "#D97706", background: "rgba(245,158,11,0.10)" }
                          : { borderColor: "transparent", background: "var(--hub-surface-soft)" }
                      }
                    >
                      <div className="font-medium">{label}</div>
                      <div className="text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                        {desc}
                      </div>
                    </button>
                  ))}
                </div>

                <div className="mt-2.5 mb-1 flex items-center justify-between text-[11px] font-semibold" style={{ color: "var(--hub-text-muted)" }}>
                  <span>润色引擎</span>
                  <span className="font-normal text-[10px]">WorkBuddy ~4s · 豆包ACP ~9s</span>
                </div>
                <div className="flex flex-wrap gap-1">
                  {agents
                    .filter((a) => a.id === "doubao" || a.id === "workbuddy" || (!a.locked && a.power === "on"))
                    .map((a) => {
                      const picked = polishEngine === a.id;
                      const isOn = !a.locked && a.power === "on";
                      return (
                        <button
                          key={a.id}
                          type="button"
                          onClick={() => {
                            onChangePolishPrefs({ polishEngine: a.id });
                            setPolishMenuOpen(false);
                          }}
                          title={a.id === "workbuddy" ? "常驻热池，热身后仅需 3~4 秒（最快）" : a.id === "doubao" ? "豆包 ACP 常驻热池，约 8~10 秒" : undefined}
                          className="inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium"
                          style={
                            picked
                              ? { borderColor: "var(--hub-accent)", background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }
                              : { borderColor: "var(--hub-border)", color: isOn ? "var(--hub-text-secondary)" : "var(--hub-text-muted)" }
                          }
                        >
                          <AgentBrandIcon id={a.id} size={13} />
                          <span>{a.name}{a.id === "workbuddy" ? " ⚡极速" : a.id === "doubao" ? " ⚡热池" : ""}</span>
                          {!isOn && <span className="text-[9px] opacity-65">(关)</span>}
                        </button>
                      );
                    })}
                </div>
              </div>
            )}
          </div>

          {voice.supported && (
            <button
              type="button"
              disabled={sending}
              onClick={voice.toggle}
              title={voice.listening ? "停止语音输入 (Alt+V)" : "中文语音口述 (Alt+V)"}
              className={`inline-flex h-8 items-center gap-1 rounded-xl border px-2.5 text-xs font-medium transition-all ${
                voice.listening ? "animate-pulse" : "hover:bg-[var(--hub-surface-hover)]"
              }`}
              style={
                voice.listening
                  ? {
                      borderColor: "var(--hub-danger)",
                      background: "var(--hub-danger)",
                      color: "#fff",
                      boxShadow: "0 0 0 3px rgba(239,68,68,0.18)",
                    }
                  : {
                      borderColor: "var(--hub-border)",
                      background: "var(--hub-surface-soft)",
                      color: "var(--hub-text-secondary)",
                    }
              }
            >
              {voice.listening ? <MicOff size={13} /> : <Mic size={13} />}
              <span className="hidden sm:inline">{voice.listening ? "停止" : "语音"}</span>
            </button>
          )}

          <button
            type="button"
            disabled={sending || (!text.trim() && pendingUploads.length === 0)}
            onClick={() => void submit(false)}
            title={sendShortcut === "ctrl_enter" ? "Ctrl+Enter 发送" : "Enter 发送（Shift+Enter 换行）"}
            className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-3 text-xs font-medium text-white transition-opacity disabled:opacity-35"
            style={{ background: !moderatorStatus.running && mode === "race" ? "#059669" : "var(--hub-accent)" }}
          >
            <SendHorizontal size={13} />
            <span className="hidden sm:inline">
              {moderatorStatus.running
                ? "插话"
                : mode === "captain"
                  ? "派单"
                  : mode === "race"
                    ? "开赛"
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
        className="shrink-0 px-2.5 pt-1 pb-[max(0.5rem,env(safe-area-inset-bottom))] md:px-6"
        style={{ background: "var(--hub-bg)" }}
      >
        <div ref={wrapRef} className="@container relative mx-auto w-full max-w-4xl">
          {!expandedEditor && slashItems.length > 0 && (
            <SlashMenu items={slashItems} selectedIndex={menuIdx} onSelect={handlePickSlash} />
          )}
          {!expandedEditor && mentionOptions.length > 0 && (
            <MentionMenu options={mentionOptions} selectedIndex={menuIdx} onSelect={handlePickMention} />
          )}

          {voice.listening && (
            <div
              className="mb-1.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-1.5 text-xs"
              style={{
                borderColor: "rgba(239,68,68,0.35)",
                background: "rgba(239,68,68,0.08)",
                color: "var(--hub-text)",
              }}
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="inline-flex h-3.5 items-center gap-0.5" aria-hidden="true">
                  {[0, 120, 240, 90].map((delayMs, i) => (
                    <span
                      key={i}
                      className="hub-voice-bar inline-block h-3.5 w-[2.5px] rounded-full"
                      style={{ background: "var(--hub-danger)", animationDelay: `${delayMs}ms` }}
                    />
                  ))}
                </span>
                <span className="font-medium" style={{ color: "var(--hub-danger)" }}>
                  {voice.autoSendPending ? "停顿完毕，即将自动发送…" : "正在聆听（中文）"}
                </span>
                {voice.interimText ? (
                  <span className="truncate text-[11px]" style={{ color: "var(--hub-text-secondary)" }}>
                    「{voice.interimText}」
                  </span>
                ) : (
                  <span className="hidden truncate text-[11px] sm:inline" style={{ color: "var(--hub-text-muted)" }}>
                    说「艾特豆包 / Gemini / Grok」可自动点名 · Alt+V 结束
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                {voice.autoSendPending && (
                  <button
                    type="button"
                    onClick={voice.clearAutoSendTimer}
                    className="rounded-lg border px-2 py-0.5 text-[11px] font-medium"
                    style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
                  >
                    取消自动发
                  </button>
                )}
                <label
                  className="inline-flex cursor-pointer select-none items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px]"
                  style={{
                    borderColor: voice.autoPolish ? "#D97706" : "var(--hub-border)",
                    background: voice.autoPolish ? "rgba(245,158,11,0.12)" : "var(--hub-surface)",
                    color: voice.autoPolish ? "#B45309" : "var(--hub-text-secondary)",
                  }}
                  title="说完后自动修正语速过快、口吃与同音错字，润色完留在框里给你微调再发"
                >
                  <input
                    type="checkbox"
                    checked={voice.autoPolish}
                    onChange={(e) => voice.setAutoPolish(e.target.checked)}
                    className="h-3 w-3 accent-amber-600"
                  />
                  说完自动润色
                </label>
                <label
                  className="inline-flex cursor-pointer select-none items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px]"
                  style={{
                    borderColor: voice.autoSend ? "var(--hub-accent)" : "var(--hub-border)",
                    background: voice.autoSend ? "var(--hub-accent-soft)" : "var(--hub-surface)",
                    color: voice.autoSend ? "var(--hub-accent)" : "var(--hub-text-secondary)",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={voice.autoSend}
                    onChange={(e) => voice.setAutoSend(e.target.checked)}
                    className="h-3 w-3 accent-[var(--hub-accent)]"
                  />
                  说完自动发
                </label>
                {text && (
                  <button
                    type="button"
                    onClick={() => {
                      voice.stop({ triggerPolish: false });
                      setText("");
                    }}
                    className="rounded-lg px-2 py-0.5 text-[11px] hover:bg-black/5"
                    style={{ color: "var(--hub-text-muted)" }}
                  >
                    清空
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => voice.stop({ triggerPolish: true })}
                  className="rounded-lg px-2 py-0.5 text-[11px] font-semibold"
                  style={{ color: "var(--hub-danger)" }}
                >
                  完成
                </button>
              </div>
            </div>
          )}

          {voice.error && !voice.listening && (
            <div
              className="mb-1.5 flex items-center justify-between gap-2 rounded-xl border px-3 py-1.5 text-xs"
              style={{
                borderColor: "rgba(239,68,68,0.3)",
                background: "rgba(239,68,68,0.06)",
                color: "var(--hub-danger)",
              }}
            >
              <span>🎤 {voice.error}</span>
              <button type="button" onClick={voice.clearError}>
                <X size={13} />
              </button>
            </div>
          )}

          {moderatorStatus.running && (
            <div
              className="mb-1.5 flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-1.5 text-xs"
              style={{ background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }}
            >
              <span className="flex items-center gap-2 font-medium">
                <span className="h-2 w-2 animate-pulse rounded-full bg-current" />
                {moderatorStatus.phase === "concluding"
                  ? "主理人正在生成会后总结…"
                  : moderatorStatus.phase === "checking"
                    ? `主理人静默旁听研判中（第 ${moderatorStatus.round} 轮）· 偏题时自动牵引`
                    : `自由交锋中（第 ${moderatorStatus.round} 轮）· 输入即可随时插话`}
              </span>
              <div className="flex items-center gap-1.5">
                {moderatorStatus.phase !== "concluding" && (
                  <button
                    type="button"
                    onClick={onConcludeModerator}
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-semibold hover:bg-black/5"
                    style={{ color: "var(--hub-accent)" }}
                    title="立刻结束讨论并让主理人输出会后总结"
                  >
                    <CheckCircle2 size={11} />
                    会后总结
                  </button>
                )}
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

          {polishing && !voice.listening && (
            <div
              className="mb-1.5 flex items-center gap-2 rounded-xl border px-3 py-1.5 text-xs"
              style={{
                borderColor: "var(--hub-warn)",
                background: "var(--hub-warn-soft)",
                color: "var(--hub-warn)",
              }}
            >
              <Loader2 size={13} className="animate-spin" />
              <span>
                正在用 {agents.find((a) => a.id === polishEngine)?.name ?? polishEngine} 自动润色你的表达，润色完留在框里给你微调…
              </span>
            </div>
          )}

          {!expandedEditor && composerCard}
        </div>
      </div>

      {/* Fullscreen Long-Prompt Editor Modal */}
      {expandedEditor && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
          onClick={() => {
            setSlashForced(false);
            setMentionForced(false);
            setPolishMenuOpen(false);
            setExpandedEditor(false);
          }}
        >
          <div className="@container relative h-[75vh] w-full max-w-4xl" onClick={(e) => e.stopPropagation()}>
            {slashItems.length > 0 && (
              <SlashMenu items={slashItems} selectedIndex={menuIdx} onSelect={handlePickSlash} />
            )}
            {mentionOptions.length > 0 && (
              <MentionMenu options={mentionOptions} selectedIndex={menuIdx} onSelect={handlePickMention} />
            )}
            {composerCard}
          </div>
        </div>
      )}
    </>
  );
}
