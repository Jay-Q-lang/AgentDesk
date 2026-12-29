import { useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  Flag,
  Lightbulb,
  Loader2,
  Lock,
  Maximize2,
  Mic,
  MicOff,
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
  DomesticAgentId,
  Message,
  SendShortcut,
  UploadedParseMeta,
} from "../../../../server/types";
import type { BridgeInfo, LocalSkill } from "../../api/client";
import { useVoiceInput } from "../../hooks/useVoiceInput";
import { AgentBrandIcon } from "../PowerPopover";
import { AttachmentChip } from "./AttachmentChip";
import { filterSlashItems, SlashMenu, type SlashItem } from "./SlashMenu";

export interface UploadingFile {
  tempId: string;
  name: string;
  previewUrl?: string;
  isImage: boolean;
  size: number;
}

export interface PendingUploadItem {
  artifact: Artifact;
  parseMeta?: UploadedParseMeta;
}

export function Composer({
  conversationId,
  agents,
  bridgeInfo,
  skills,
  primaryWorkerId,
  sendShortcut,
  hasRunningMessage,
  quoteMessage,
  onClearQuote,
  pendingUploads,
  uploadingFiles = [],
  onUploadFile,
  onRemoveUpload,
  onPreviewArtifact,
  activeSkill,
  onSelectSkill,
  onSend,
  onSteer,
  onStopRunning,
  onStartRace,
  onExecuteCommand,
  onOpenPower,
  uploadTriggerSeq,
}: {
  conversationId: string;
  agents: AgentConfig[];
  bridgeInfo: BridgeInfo | null;
  skills: LocalSkill[];
  primaryWorkerId: DomesticAgentId;
  sendShortcut: SendShortcut;
  hasRunningMessage: boolean;
  quoteMessage: Message | null;
  onClearQuote: () => void;
  pendingUploads: PendingUploadItem[];
  uploadingFiles?: UploadingFile[];
  onUploadFile: (file: File) => void;
  onRemoveUpload: (id: string) => void;
  onPreviewArtifact: (art: Artifact) => void;
  activeSkill: LocalSkill | null;
  onSelectSkill: (skill: LocalSkill | null) => void;
  onSend: (text: string, opts?: { targetAgentId?: AgentId; includeDiff?: boolean }) => Promise<void>;
  onSteer: (text: string) => Promise<void>;
  onStopRunning: () => void;
  onStartRace: (goal: string) => Promise<void>;
  onExecuteCommand: (cmdId: string, argText: string) => void;
  onOpenPower: () => void;
  uploadTriggerSeq?: number;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [slashForced, setSlashForced] = useState(false);
  const [menuIdx, setMenuIdx] = useState(0);
  const [expandedEditor, setExpandedEditor] = useState(false);
  const [brainMenuOpen, setBrainMenuOpen] = useState(false);
  const [consultBrainId, setConsultBrainId] = useState<AgentId | null>(null);
  const [includeDiff, setIncludeDiff] = useState(false);
  const [raceMode, setRaceMode] = useState(false);

  useEffect(() => {
    setConsultBrainId(null);
    setIncludeDiff(false);
    setRaceMode(false);
    setBrainMenuOpen(false);
    setSlashForced(false);
  }, [conversationId]);

  const areaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const sendingRef = useRef(false);
  const submitRef = useRef<(overrideText?: string) => Promise<void>>(async () => {});

  const primaryWorkerName = agents.find((a) => a.id === primaryWorkerId)?.name ?? primaryWorkerId;
  const foreignBrains = useMemo(() => agents.filter((a) => a.group === "brain"), [agents]);
  const openTabsSet = useMemo(() => new Set(bridgeInfo?.openProviders ?? []), [bridgeInfo?.openProviders]);
  const activeBrain = consultBrainId ? foreignBrains.find((b) => b.id === consultBrainId) ?? null : null;

  // Trigger hidden file input when welcome card "拖入 Office / PDF" is clicked
  const prevTriggerRef = useRef(uploadTriggerSeq ?? 0);
  useEffect(() => {
    if (uploadTriggerSeq && uploadTriggerSeq !== prevTriggerRef.current) {
      prevTriggerRef.current = uploadTriggerSeq;
      fileRef.current?.click();
    }
  }, [uploadTriggerSeq]);

  const voice = useVoiceInput({
    currentText: text,
    onChangeText: (next) => {
      setText(next);
      if (!next.startsWith("/")) setSlashForced(false);
    },
    onAutoSend: (finalText) => {
      void submitRef.current(finalText);
    },
    disabled: sending,
  });

  // Compact 1-line auto-growing textarea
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

  const slashItems = useMemo(
    () => (slashMatch !== null ? filterSlashItems(slashMatch, skills) : []),
    [slashMatch, skills]
  );

  useEffect(() => {
    setMenuIdx(0);
  }, [slashMatch]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (brainMenuOpen || slashForced) {
          setBrainMenuOpen(false);
          setSlashForced(false);
        }
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-hub-popover]")) return;
      if (wrapRef.current && target && !wrapRef.current.contains(target)) {
        setBrainMenuOpen(false);
        setSlashForced(false);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onMouseDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onMouseDown);
    };
  }, [brainMenuOpen, slashForced]);

  const handlePickSlash = (item: SlashItem) => {
    setSlashForced(false);
    if (item.kind === "skill" && item.skill) {
      onSelectSkill(item.skill);
      setText("");
      areaRef.current?.focus();
      return;
    }
    if (item.id === "cmd:rule") {
      setText("/规则 ");
      areaRef.current?.focus();
      return;
    }
    setText("");
    onExecuteCommand(item.id, "");
  };

  const steerActive = hasRunningMessage && !consultBrainId && !raceMode;

  const submit = async (overrideText?: string) => {
    if (sendingRef.current) return;
    voice.stop();
    const trimmed = (overrideText ?? text).trim();
    if (!trimmed && pendingUploads.length === 0) return;

    if (trimmed.startsWith("/")) {
      const [cmd, ...rest] = trimmed.split(/\s+/);
      const arg = rest.join(" ").trim();
      const map: Record<string, string> = {
        "/规则": "cmd:rule",
        "/文件": "cmd:files",
        "/改动": "cmd:review",
        "/终端": "cmd:terminal",
        "/电源": "cmd:power",
        "/ip": "cmd:ip",
      };
      const matched = map[cmd.toLowerCase()] ?? map[cmd];
      if (matched) {
        setText("");
        setSlashForced(false);
        onExecuteCommand(matched, arg);
        return;
      }
    }

    sendingRef.current = true;
    setSending(true);
    setSlashForced(false);
    setBrainMenuOpen(false);
    setExpandedEditor(false);
    try {
      if (raceMode) {
        await onStartRace(trimmed);
        setRaceMode(false);
      } else if (consultBrainId) {
        await onSend(trimmed, { targetAgentId: consultBrainId, includeDiff });
        setConsultBrainId(null);
        setIncludeDiff(false);
      } else if (hasRunningMessage) {
        await onSteer(trimmed);
      } else {
        await onSend(trimmed);
      }
      setText("");
    } catch {
      // Error toast surfaced by caller; preserve user's draft
    } finally {
      sendingRef.current = false;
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

    const isTouch = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
    if (!isTouch && e.key === "Enter") {
      if (sendShortcut === "ctrl_enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        if (!sendingRef.current) void submit();
      } else if (sendShortcut === "enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        if (!sendingRef.current) void submit();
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
    : steerActive
      ? "输入纠偏或补充要求，按回车立即插话微调…"
      : activeBrain
        ? `向 ${activeBrain.name} 咨询方案或分析已上传文档（纯只读不改文件）…`
        : raceMode
          ? "输入需求，让豆包与 WorkBuddy 在双沙箱同时实现并自动实测打分…"
          : `交给 ${primaryWorkerName} 直接干活，可拖文档或输 / …`;

  const hasTopStrip =
    Boolean(activeBrain) ||
    raceMode ||
    Boolean(quoteMessage) ||
    Boolean(activeSkill) ||
    uploadingFiles.length > 0 ||
    pendingUploads.length > 0;

  const canSubmit = Boolean(text.trim() || pendingUploads.length > 0) && !sending;

  const composerCard = (
    <div
      className={`hub-composer-glass flex flex-col overflow-hidden rounded-[22px] border ${
        steerActive ? "hub-composer-running" : ""
      } ${expandedEditor ? "h-full" : ""}`}
      style={{
        borderColor: activeBrain
          ? "rgba(16, 185, 129, 0.55)"
          : raceMode || steerActive
            ? "rgba(var(--hub-accent-rgb), 0.55)"
            : "var(--hub-border)",
      }}
    >
      {/* Top context strip: Foreign Brain Consult Banner / Race Mode Banner / Quote / Pending Attachments */}
      {hasTopStrip && (
        <div
          className="space-y-1.5 border-b px-3 py-2"
          style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-surface-soft)" }}
        >
          {/* Active Foreign Brain Consult Banner */}
          {activeBrain && (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-2.5 py-1.5 text-[11.5px]"
              style={{
                borderColor: "rgba(16, 185, 129, 0.35)",
                background: "var(--hub-emerald-soft)",
                color: "var(--hub-text)",
              }}
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <AgentBrandIcon id={activeBrain.id} size={16} />
                <span className="font-medium">
                  💡 本次向 {activeBrain.name} 提问（纯只读外脑 · 自动附带已解析资料）
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2.5">
                <label className="inline-flex cursor-pointer items-center gap-1 text-[11px]" style={{ color: "var(--hub-text-secondary)" }}>
                  <input
                    type="checkbox"
                    checked={includeDiff}
                    onChange={(e) => setIncludeDiff(e.target.checked)}
                  />
                  <span>附带当前 Git Diff</span>
                </label>
                <button
                  type="button"
                  onClick={() => {
                    setConsultBrainId(null);
                    setIncludeDiff(false);
                  }}
                  aria-label="取消外脑咨询"
                  className="rounded p-0.5 hover:bg-black/10"
                  style={{ color: "var(--hub-text-secondary)" }}
                >
                  <X size={13} />
                </button>
              </div>
            </div>
          )}

          {/* Active Horse Race Mode Banner */}
          {raceMode && (
            <div
              className="flex items-center justify-between gap-2 rounded-xl border px-2.5 py-1.5 text-[11.5px]"
              style={{
                borderColor: "rgba(47, 107, 255, 0.35)",
                background: "var(--hub-accent-soft)",
                color: "var(--hub-text)",
              }}
            >
              <span className="font-medium">
                🏁 双人赛马：豆包与 WorkBuddy 在独立 Git 沙箱同时实现并自动跑验证门禁打分
              </span>
              <button
                type="button"
                onClick={() => setRaceMode(false)}
                aria-label="取消双人赛马"
                className="rounded p-0.5 hover:bg-black/10"
                style={{ color: "var(--hub-text-secondary)" }}
              >
                <X size={13} />
              </button>
            </div>
          )}

          {/* Quote preview */}
          {quoteMessage && (
            <div
              className="flex items-center justify-between gap-2 rounded-xl border-l-2 px-2.5 py-1 text-[11px]"
              style={{
                borderColor: "var(--hub-accent)",
                background: "var(--hub-surface)",
                color: "var(--hub-text-secondary)",
              }}
            >
              <span className="truncate">
                引用 {quoteMessage.role === "user" ? "我" : agents.find((a) => a.id === quoteMessage.agentId)?.name ?? "AI"}：
                {quoteMessage.content.replace(/\s+/g, " ").slice(0, 90)}
              </span>
              <button
                type="button"
                onClick={onClearQuote}
                className="shrink-0 rounded p-0.5 hover:bg-[var(--hub-surface-hover)]"
                style={{ color: "var(--hub-text-muted)" }}
              >
                <X size={12} />
              </button>
            </div>
          )}

          {/* Active Skill & Attachment Chips */}
          {(activeSkill || uploadingFiles.length > 0 || pendingUploads.length > 0) && (
            <div className="flex flex-wrap items-center gap-1.5">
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
                  className="inline-flex max-w-[220px] items-center gap-1.5 rounded-xl border px-2 py-1 text-[11px]"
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
                  <span className="shrink-0 text-[10px]" style={{ color: "var(--hub-accent)" }}>
                    上传解析中…
                  </span>
                </span>
              ))}
              {pendingUploads.map((item) => (
                <AttachmentChip
                  key={item.artifact.id}
                  artifact={item.artifact}
                  parseMeta={item.parseMeta}
                  variant="composer"
                  onPreview={onPreviewArtifact}
                  onRemove={onRemoveUpload}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* Voice listening banner */}
      {voice.listening && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-[11px]"
          style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-danger-soft)", color: "var(--hub-danger)" }}
        >
          <div className="flex items-center gap-2">
            <span className="inline-flex h-3 items-center gap-0.5">
              <span className="hub-voice-bar h-full w-0.5 rounded-full bg-current" />
              <span className="hub-voice-bar h-full w-0.5 rounded-full bg-current [animation-delay:140ms]" />
              <span className="hub-voice-bar h-full w-0.5 rounded-full bg-current [animation-delay:280ms]" />
            </span>
            <span className="font-medium">
              {voice.autoSendPending ? "停顿自动发送中…" : voice.interimText ? `识别中：${voice.interimText}` : "正在收音（Alt+V 停止）"}
            </span>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-1 text-[10.5px]" style={{ color: "var(--hub-text-secondary)" }}>
            <input
              type="checkbox"
              checked={voice.autoSend}
              onChange={(e) => voice.setAutoSend(e.target.checked)}
            />
            <span>停顿自动发</span>
          </label>
        </div>
      )}

      {voice.error && (
        <div
          className="flex items-center justify-between gap-2 border-b px-3 py-1.5 text-[11px]"
          style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-warn-soft)", color: "var(--hub-warn)" }}
        >
          <span>{voice.error}</span>
          <button type="button" onClick={voice.clearError} className="rounded p-0.5">
            <X size={12} />
          </button>
        </div>
      )}

      {/* Upper Layer: Sleek 1-line auto-growing editor + subtle expand icon */}
      <div className={`relative flex ${expandedEditor ? "min-h-0 flex-1" : ""}`}>
        <textarea
          ref={areaRef}
          rows={expandedEditor ? 14 : 1}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            if (!e.target.value.startsWith("/")) setSlashForced(false);
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={placeholder}
          className={`w-full resize-none bg-transparent px-3.5 pt-2.5 pb-2 pr-10 text-[15px] leading-snug outline-none placeholder:text-[var(--hub-text-muted)] md:text-[14px] ${
            expandedEditor ? "h-full" : "min-h-[38px]"
          }`}
        />
        <button
          type="button"
          onClick={() => {
            setSlashForced(false);
            setBrainMenuOpen(false);
            setExpandedEditor((v) => !v);
          }}
          title={expandedEditor ? "收起输入框" : "放大编辑长需求"}
          className="absolute right-2 top-2 rounded-lg p-1 transition-colors hover:bg-[var(--hub-surface-hover)]"
          style={{ color: "var(--hub-text-muted)" }}
        >
          {expandedEditor ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
        </button>
      </div>

      {/* Bottom Toolbar (@container responsive) */}
      <div
        className="flex flex-wrap items-center justify-between gap-1.5 border-t px-2.5 py-1.5 @[520px]:flex-nowrap"
        style={{ borderColor: "var(--hub-border-subtle)" }}
      >
        {/* Left: [📎 附件] [/ 技能] [💡 问外脑] [🏁 双人赛马] */}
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
            className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 text-xs transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={{ color: "var(--hub-text-secondary)" }}
            title="上传附件（Office / PDF / 图片 / 代码）"
          >
            <Paperclip size={14} />
            <span className="hidden @[480px]:inline">附件</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setBrainMenuOpen(false);
              setSlashForced((v) => !v);
              areaRef.current?.focus();
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 text-xs transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={{
              color: slashForced || slashMatch !== null ? "var(--hub-accent)" : "var(--hub-text-secondary)",
              background: slashForced || slashMatch !== null ? "var(--hub-accent-soft)" : "transparent",
            }}
            title="工作台命令与本地技能 (/)"
          >
            <Slash size={13} />
            <span className="hidden @[480px]:inline">技能</span>
          </button>

          {/* 💡 Consult Foreign Brain button (popover anchored to wrapper so 390px mobile never overflows!) */}
          <button
            type="button"
            onClick={() => {
              setSlashForced(false);
              setBrainMenuOpen((v) => !v);
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={
              activeBrain || brainMenuOpen
                ? { background: "var(--hub-emerald-soft)", color: "var(--hub-emerald)" }
                : { color: "var(--hub-text-secondary)" }
            }
            title="按需咨询国外免费网页外脑（纯只读 · 自动附带已解析资料）"
          >
            <Lightbulb size={13} />
            <span>{activeBrain ? `外脑:${activeBrain.name}` : "问外脑"}</span>
          </button>

          {/* 🏁 Dual-Worker Horse Race toggle */}
          <button
            type="button"
            onClick={() => {
              setBrainMenuOpen(false);
              setConsultBrainId(null);
              setRaceMode((v) => !v);
              areaRef.current?.focus();
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={
              raceMode
                ? { background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }
                : { color: "var(--hub-text-secondary)" }
            }
            title="双人赛马：豆包与 WorkBuddy 在独立 Git 沙箱同时实现并实测对比"
          >
            <Flag size={13} />
            <span className="hidden @[400px]:inline">双人赛马</span>
          </button>
        </div>

        {/* Right: [🎤 语音 (if supported)] + Primary Action ('发送' or '⚡ 插话微调' + '■ 停止') */}
        <div className="flex shrink-0 items-center gap-1.5">
          {voice.supported && (
            <button
              type="button"
              onClick={voice.toggle}
              title={voice.listening ? "停止语音听写 (Alt+V)" : "语音听写输入 (Alt+V)"}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs transition-colors hover:bg-[var(--hub-surface-hover)]"
              style={
                voice.listening
                  ? { background: "var(--hub-danger-soft)", color: "var(--hub-danger)" }
                  : { color: "var(--hub-text-secondary)" }
              }
            >
              {voice.listening ? <MicOff size={14} /> : <Mic size={14} />}
              <span className="hidden @[560px]:inline">{voice.listening ? "停麦" : "语音"}</span>
            </button>
          )}

          {steerActive ? (
            <>
              <button
                type="button"
                onClick={onStopRunning}
                title="直接停止当前执行"
                className="inline-flex items-center gap-1 rounded-xl border px-2.5 py-1.5 text-xs font-medium transition-colors hover:brightness-95"
                style={{
                  borderColor: "rgba(217, 45, 32, 0.35)",
                  background: "var(--hub-danger-soft)",
                  color: "var(--hub-danger)",
                }}
              >
                <Square size={10} fill="currentColor" />
                <span>停止</span>
              </button>
              <button
                type="button"
                disabled={!canSubmit}
                onClick={() => void submit()}
                className="inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold text-white shadow-xs transition-opacity disabled:opacity-40"
                style={{ background: "var(--hub-warn)" }}
                title="打断当前跑偏输出，保留已完成改动并按新要求继续执行"
              >
                {sending ? <Loader2 size={13} className="animate-spin" /> : <Zap size={13} />}
                <span>插话微调</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={!canSubmit}
              onClick={() => void submit()}
              className={`${activeBrain || raceMode ? "text-white shadow-sm transition-all hover:brightness-105 active:scale-[0.97]" : "hub-btn-primary"} inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold disabled:opacity-40`}
              style={
                activeBrain
                  ? { background: "linear-gradient(135deg, #10b981, #059669)", boxShadow: "0 6px 16px -4px rgba(16,185,129,0.45), inset 0 1px 0 rgba(255,255,255,0.28)" }
                  : raceMode
                    ? { background: "linear-gradient(135deg, #10b981, #047857)", boxShadow: "0 6px 16px -4px rgba(5,150,105,0.45), inset 0 1px 0 rgba(255,255,255,0.28)" }
                    : undefined
              }
            >
              {sending ? (
                <Loader2 size={13} className="animate-spin" />
              ) : raceMode ? (
                <Flag size={13} />
              ) : (
                <SendHorizontal size={13} />
              )}
              <span>
                {raceMode ? "发起赛马" : activeBrain ? `问 ${activeBrain.name}` : "发送"}
              </span>
            </button>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div
      ref={wrapRef}
      className="relative z-10 shrink-0 px-3 pt-1.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-6"
    >
      <div className="@container relative mx-auto w-full max-w-4xl">
        {!expandedEditor && slashItems.length > 0 && (
          <SlashMenu items={slashItems} selectedIndex={menuIdx} onSelect={handlePickSlash} />
        )}

        {brainMenuOpen && !expandedEditor && (
          <div
            data-hub-popover="brain-picker"
            className="hub-glass-popover absolute bottom-full left-0 right-0 z-40 mb-2 rounded-2xl p-2 text-xs sm:right-auto sm:w-80"
          >
            <div className="mb-1.5 flex items-center justify-between px-1.5">
              <span className="text-[11px] font-semibold" style={{ color: "var(--hub-text)" }}>
                💡 选择国外外脑（纯只读顾问）
              </span>
              <button
                type="button"
                onClick={() => {
                  setBrainMenuOpen(false);
                  onOpenPower();
                }}
                className="text-[10.5px] font-medium hover:underline"
                style={{ color: "var(--hub-accent)" }}
              >
                电源管理
              </button>
            </div>

            <div className="space-y-1">
              {foreignBrains.map((brain) => {
                const isOn = !brain.locked && brain.power === "on";
                const tabOpen = openTabsSet.has(brain.id);
                const picked = consultBrainId === brain.id;
                return (
                  <div
                    key={brain.id}
                    className="flex items-center justify-between gap-2 rounded-xl border px-2.5 py-2 transition-colors"
                    style={{
                      borderColor: picked ? "var(--hub-emerald)" : "var(--hub-border-subtle)",
                      background: picked ? "var(--hub-emerald-soft)" : "var(--hub-surface-soft)",
                    }}
                  >
                    <button
                      type="button"
                      disabled={!isOn}
                      onClick={() => {
                        setConsultBrainId(picked ? null : brain.id);
                        setRaceMode(false);
                        setBrainMenuOpen(false);
                        areaRef.current?.focus();
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      <AgentBrandIcon id={brain.id} size={22} />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-xs font-semibold">
                          <span>{brain.name}</span>
                          {picked && <CheckCircle2 size={12} style={{ color: "var(--hub-emerald)" }} />}
                        </div>
                        <div className="text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
                          {brain.locked
                            ? "已锁定 · 请先在扩展桥解锁"
                            : !isOn
                              ? "已断电 · 核验 IP 后手动开启"
                              : tabOpen
                                ? "在线 · 网页标签就绪"
                                : "已通电 · 待开网页标签"}
                        </div>
                      </div>
                    </button>

                    {!isOn && (
                      <button
                        type="button"
                        onClick={() => {
                          setBrainMenuOpen(false);
                          onOpenPower();
                        }}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg border px-2 py-1 text-[10.5px] font-medium hover:bg-[var(--hub-surface-hover)]"
                        style={{
                          borderColor: "var(--hub-border)",
                          background: "var(--hub-surface)",
                          color: "var(--hub-accent)",
                        }}
                      >
                        {brain.locked ? <Lock size={10} /> : <Zap size={10} />}
                        {brain.locked ? "去解锁" : "去通电"}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {expandedEditor ? (
          <div className="fixed inset-0 z-[62] flex items-center justify-center bg-black/45 p-3 backdrop-blur-[2px] md:p-8">
            <div className="relative h-[78vh] w-full max-w-3xl">{composerCard}</div>
          </div>
        ) : (
          composerCard
        )}
      </div>
    </div>
  );
}
