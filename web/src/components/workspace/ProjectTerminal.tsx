import { useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  Eraser,
  ExternalLink,
  Globe,
  Loader2,
  Play,
  ShieldAlert,
  Square,
  Terminal,
  Wrench,
} from "lucide-react";
import type { TerminalSnapshot } from "../../../../server/types";
import { api } from "../../api/client";

const QUICK_CMDS = ["git status", "npm test", "npm run dev", "pytest"];

function formatDuration(ms?: number | null): string | null {
  if (!ms || ms <= 0) return null;
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function ProjectTerminal({
  conversationId,
  workDir,
  directLoopback,
  snapshot,
  primaryWorkerName,
  onSyncSnapshot,
  onClearOutput,
  onFixError,
  onToast,
}: {
  conversationId: string;
  workDir?: string;
  directLoopback: boolean;
  snapshot: TerminalSnapshot | null;
  primaryWorkerName: string;
  onSyncSnapshot: (snap: TerminalSnapshot) => void;
  onClearOutput: () => void;
  onFixError: (prompt: string) => void;
  onToast: (msg: string) => void;
}) {
  const [cmdInput, setCmdInput] = useState("");
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stickBottom, setStickBottom] = useState(true);
  const stickBottomRef = useRef(true);
  const startingRef = useRef(false);
  const stoppingRef = useRef(false);
  const consoleRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    stickBottomRef.current = true;
    setStickBottom(true);
    if (!directLoopback || !conversationId) return;
    let cancelled = false;
    void api
      .getTerminal(conversationId)
      .then((res) => {
        if (!cancelled && res.snapshot) onSyncSnapshot(res.snapshot);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [conversationId, directLoopback, onSyncSnapshot]);

  const output = snapshot?.output ?? "";
  const status = snapshot?.status ?? "idle";
  const isRunning = status === "running";
  const detectedUrls = snapshot?.detectedUrls ?? [];
  const exitFailed =
    (status === "exited" && snapshot?.exitCode !== null && snapshot?.exitCode !== 0) ||
    status === "error";

  useEffect(() => {
    const el = consoleRef.current;
    if (!el || !stickBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [output]);

  const handleConsoleScroll = () => {
    const el = consoleRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    if (stickBottomRef.current !== nearBottom) {
      stickBottomRef.current = nearBottom;
      setStickBottom(nearBottom);
    }
  };

  const handleStart = async (overrideCmd?: string) => {
    const cmd = (overrideCmd ?? cmdInput).trim();
    if (!cmd || startingRef.current) return;
    startingRef.current = true;
    setCmdInput(cmd);
    setStarting(true);
    stickBottomRef.current = true;
    setStickBottom(true);
    try {
      const res = await api.startTerminal(conversationId, cmd);
      if (res.snapshot) onSyncSnapshot(res.snapshot);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "启动终端命令失败");
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };

  const handleStop = async () => {
    if (stoppingRef.current) return;
    stoppingRef.current = true;
    setStopping(true);
    try {
      const res = await api.stopTerminal(conversationId);
      if (res.snapshot) onSyncSnapshot(res.snapshot);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "停止命令失败");
    } finally {
      stoppingRef.current = false;
      setStopping(false);
    }
  };

  if (!directLoopback) {
    return (
      <div
        className="flex flex-col items-center rounded-2xl border p-6 text-center"
        style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
      >
        <div
          className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl"
          style={{ background: "var(--hub-warn-soft)", color: "var(--hub-warn)" }}
        >
          <ShieldAlert size={20} />
        </div>
        <div className="text-[13px] font-semibold">本机终端受回环安全保护</div>
        <p className="mt-1.5 text-[11.5px] leading-relaxed" style={{ color: "var(--hub-text-muted)" }}>
          终端命令执行出于安全仅限电脑本机（127.0.0.1）使用。手机远程访问时仍可直接让主力干将执行任务并查看文件预览与 Diff。
        </p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      {/* Header & working dir */}
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold">
          <Terminal size={13} style={{ color: "var(--hub-accent)" }} />
          实时项目终端
        </span>
        {workDir && (
          <span
            className="max-w-[170px] truncate font-mono text-[10px]"
            style={{ color: "var(--hub-text-muted)" }}
            title={workDir}
          >
            {workDir}
          </span>
        )}
      </div>

      {/* Quick Command Pills */}
      <div className="flex flex-wrap gap-1">
        {QUICK_CMDS.map((q) => (
          <button
            key={q}
            type="button"
            disabled={starting}
            onClick={() => void handleStart(q)}
            className="rounded-lg border px-2 py-0.5 font-mono text-[10.5px] transition-colors hover:border-[var(--hub-accent)] hover:bg-[var(--hub-surface-hover)] disabled:opacity-45"
            style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)", color: "var(--hub-text-secondary)" }}
          >
            {q}
          </button>
        ))}
      </div>

      {/* Input + Run / Stop / Clear */}
      <form
        className="flex items-center gap-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          void handleStart();
        }}
      >
        <input
          value={cmdInput}
          onChange={(e) => setCmdInput(e.target.value)}
          placeholder="输入命令，如 npm run dev / pytest…"
          className="min-w-0 flex-1 rounded-xl border px-2.5 py-1.5 font-mono text-[11.5px] outline-none focus:border-[var(--hub-accent)]"
          style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
        />
        {isRunning ? (
          <button
            type="button"
            disabled={stopping}
            onClick={() => void handleStop()}
            className="inline-flex shrink-0 items-center gap-1 rounded-xl px-2.5 py-1.5 text-[11px] font-medium text-white disabled:opacity-50"
            style={{ background: "var(--hub-danger)" }}
          >
            {stopping ? <Loader2 size={11} className="animate-spin" /> : <Square size={10} fill="currentColor" />}
            停止
          </button>
        ) : (
          <button
            type="submit"
            disabled={starting || !cmdInput.trim()}
            className="hub-btn-primary inline-flex shrink-0 items-center gap-1 rounded-xl px-2.5 py-1.5 text-[11px] font-semibold disabled:opacity-45"
          >
            {starting ? <Loader2 size={11} className="animate-spin" /> : <Play size={10} fill="currentColor" />}
            运行
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            stickBottomRef.current = true;
            setStickBottom(true);
            onClearOutput();
          }}
          disabled={!output}
          title="清空屏幕输出"
          className="rounded-xl border p-1.5 transition-colors hover:bg-[var(--hub-surface-hover)] disabled:opacity-35"
          style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }}
        >
          <Eraser size={13} />
        </button>
      </form>

      {/* Detected localhost preview URLs */}
      {detectedUrls.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {detectedUrls.map((url) => (
            <a
              key={url}
              href={url}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex max-w-full items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[11px] font-semibold transition-all hover:brightness-95"
              style={{
                borderColor: "rgba(16, 185, 129, 0.45)",
                background: "var(--hub-emerald-soft)",
                color: "var(--hub-emerald)",
              }}
            >
              <Globe size={12} className="shrink-0" />
              <span className="truncate">打开预览 {url}</span>
              <ExternalLink size={11} className="shrink-0" />
            </a>
          ))}
        </div>
      )}

      {/* Status Row + One-Click Fix Error */}
      {(status !== "idle" || snapshot?.command) && (
        <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10.5px]">
          <div className="flex min-w-0 items-center gap-1.5">
            {isRunning ? (
              <span className="inline-flex items-center gap-1 font-medium" style={{ color: "var(--hub-accent)" }}>
                <Loader2 size={11} className="animate-spin" />
                运行中
              </span>
            ) : status === "exited" && snapshot?.exitCode === 0 ? (
              <span className="font-semibold" style={{ color: "var(--hub-emerald)" }}>
                ✅ 完成 (exit 0{formatDuration(snapshot?.durationMs) ? ` · ${formatDuration(snapshot?.durationMs)}` : ""})
              </span>
            ) : status === "stopped" ? (
              <span className="font-medium" style={{ color: "var(--hub-warn)" }}>
                ■ 已手动停止
              </span>
            ) : exitFailed ? (
              <span className="font-semibold" style={{ color: "var(--hub-danger)" }}>
                ❌ 失败 (exit {snapshot?.exitCode ?? "?"}
                {formatDuration(snapshot?.durationMs) ? ` · ${formatDuration(snapshot?.durationMs)}` : ""})
              </span>
            ) : null}
            {snapshot?.command && (
              <span
                className="truncate font-mono text-[10px]"
                style={{ color: "var(--hub-text-muted)" }}
                title={snapshot.command}
              >
                $ {snapshot.command}
              </span>
            )}
          </div>

          {exitFailed && (
            <button
              type="button"
              onClick={() =>
                onFixError(
                  `在项目目录执行 \`${snapshot?.command || cmdInput || "终端命令"}\` 失败（exit ${snapshot?.exitCode ?? "非零"}），请定位原因并直接修复，修完后验证通过：\n\n\`\`\`\n${output.slice(-2500)}\n\`\`\``
                )
              }
              className="inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-[10.5px] font-medium text-white transition-opacity hover:opacity-90"
              style={{ background: "var(--hub-danger)" }}
            >
              <Wrench size={10} />
              交给 {primaryWorkerName} 修报错
            </button>
          )}
        </div>
      )}

      {/* Obsidian Frosted Streaming Console */}
      <div className="hub-terminal-shell relative flex min-h-[260px] flex-1 flex-col overflow-hidden rounded-2xl">
        <div
          className="flex shrink-0 items-center justify-between border-b px-3 py-1.5 text-[10px]"
          style={{ borderColor: "rgba(148, 168, 210, 0.14)", background: "rgba(255, 255, 255, 0.03)", color: "#8B98B3" }}
        >
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-rose-400/80" />
            <span className="h-2 w-2 rounded-full bg-amber-400/80" />
            <span className="h-2 w-2 rounded-full bg-emerald-400/80" />
            <span className="ml-1 font-mono">{isRunning ? "running" : "terminal"}</span>
          </span>
          <span className="font-mono opacity-75">UTF-8 · SSE</span>
        </div>
        <pre
          ref={consoleRef}
          onScroll={handleConsoleScroll}
          className="min-h-[230px] flex-1 max-h-[54vh] overflow-auto whitespace-pre-wrap break-all p-3 font-mono text-[11px] leading-relaxed"
          style={{ color: "#DCE3F0" }}
        >
          {output ? (
            output
          ) : (
            <span style={{ color: "#6E7B91" }}>
              {"$ 等待运行命令…\n支持实时流式日志（如 npm run dev / pytest），自动识别 localhost 预览链接。"}
            </span>
          )}
        </pre>

        {!stickBottom && output && (
          <button
            type="button"
            onClick={() => {
              stickBottomRef.current = true;
              setStickBottom(true);
              if (consoleRef.current) {
                consoleRef.current.scrollTop = consoleRef.current.scrollHeight;
              }
            }}
            className="absolute right-3 bottom-3 inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[10.5px] font-medium text-white shadow-lg"
            style={{ background: "var(--hub-accent)" }}
          >
            <ArrowDown size={11} />
            回到最新
          </button>
        )}
      </div>
    </div>
  );
}
