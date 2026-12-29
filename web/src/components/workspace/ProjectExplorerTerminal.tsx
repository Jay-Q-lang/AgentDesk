import { useCallback, useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  Folder,
  FolderOpen,
  Loader2,
  Play,
  RefreshCw,
  Terminal,
  Wrench,
} from "lucide-react";
import type { Artifact } from "../../../../server/types";
import { api, type FileTreeEntry, type ShellCommandResult } from "../../api/client";

const QUICK_CMDS = ["git status", "npm test", "pytest", "npm run build"];

export function ProjectExplorerTerminal({
  conversationId,
  workDir,
  directLoopback,
  onOpenArtifact,
  onSendErrorToCaptain,
  onToast,
}: {
  conversationId: string;
  workDir?: string;
  directLoopback: boolean;
  onOpenArtifact: (art: Artifact) => void;
  onSendErrorToCaptain?: (prompt: string) => void;
  onToast: (msg: string) => void;
}) {
  // Lazy folder tree state: relativeDir ("" for root) -> entries
  const [treeMap, setTreeMap] = useState<Record<string, FileTreeEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingTree, setLoadingTree] = useState(false);

  // Built-in lightweight terminal state
  const [cmdInput, setCmdInput] = useState("");
  const [runningCmd, setRunningCmd] = useState(false);
  const [lastResult, setLastResult] = useState<ShellCommandResult | null>(null);

  const loadDir = useCallback(
    async (relDir: string) => {
      if (!conversationId) return;
      if (relDir === "") setLoadingTree(true);
      try {
        const res = await api.listFileTree(conversationId, relDir);
        setTreeMap((prev) => ({ ...prev, [relDir]: res.entries }));
      } catch (err) {
        if (relDir === "") {
          onToast(err instanceof Error ? err.message : "加载项目文件树失败");
        }
      } finally {
        if (relDir === "") setLoadingTree(false);
      }
    },
    [conversationId, onToast]
  );

  useEffect(() => {
    setTreeMap({});
    setExpandedDirs({});
    setLastResult(null);
    void loadDir("");
  }, [loadDir, workDir]);

  const toggleDir = (relDir: string) => {
    const nextOpen = !expandedDirs[relDir];
    setExpandedDirs((prev) => ({ ...prev, [relDir]: nextOpen }));
    if (nextOpen && !treeMap[relDir]) {
      void loadDir(relDir);
    }
  };

  const openFilePreview = async (entry: FileTreeEntry) => {
    try {
      const res = await api.registerPreviewFile(conversationId, entry.path);
      onOpenArtifact(res.artifact);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "预览文件失败");
    }
  };

  const runCommand = async (overrideCmd?: string) => {
    const cmd = (overrideCmd ?? cmdInput).trim();
    if (!cmd || runningCmd) return;
    setCmdInput(cmd);
    setRunningCmd(true);
    try {
      const res = await api.runTerminalCommand(conversationId, cmd);
      setLastResult(res.result);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "执行命令失败");
    } finally {
      setRunningCmd(false);
    }
  };

  const renderNodes = (relDir: string, depth: number) => {
    const entries = treeMap[relDir] ?? [];
    if (entries.length === 0 && depth === 0 && !loadingTree) {
      return (
        <p className="px-2 py-2 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
          目录为空
        </p>
      );
    }
    return entries.map((entry) => {
      const open = Boolean(expandedDirs[entry.relativePath]);
      return (
        <div key={entry.relativePath}>
          <button
            type="button"
            onClick={() => (entry.isDir ? toggleDir(entry.relativePath) : void openFilePreview(entry))}
            className="flex w-full items-center gap-1.5 rounded-lg py-1 pr-2 text-left text-[11.5px] transition-colors hover:bg-[var(--hub-surface-hover)]"
            style={{ paddingLeft: `${8 + depth * 12}px` }}
            title={entry.relativePath}
          >
            {entry.isDir ? (
              <>
                <span style={{ color: "var(--hub-text-muted)" }}>
                  {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                </span>
                {open ? (
                  <FolderOpen size={13} className="shrink-0" style={{ color: "var(--hub-accent)" }} />
                ) : (
                  <Folder size={13} className="shrink-0" style={{ color: "var(--hub-accent)" }} />
                )}
              </>
            ) : (
              <>
                <span className="w-[11px] shrink-0" />
                <FileCode2 size={12} className="shrink-0" style={{ color: "var(--hub-text-muted)" }} />
              </>
            )}
            <span className="truncate" style={{ color: "var(--hub-text)" }}>
              {entry.name}
            </span>
          </button>
          {entry.isDir && open && renderNodes(entry.relativePath, depth + 1)}
        </div>
      );
    });
  };

  const combinedOutput = lastResult
    ? [lastResult.stdout.trim(), lastResult.stderr.trim()].filter(Boolean).join("\n")
    : "";

  return (
    <div className="space-y-3">
      {/* 1. Interactive Project File Tree */}
      <section className="rounded-xl border p-2.5" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}>
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <FolderOpen size={13} style={{ color: "var(--hub-accent)" }} />
            <span className="truncate text-[11px] font-semibold">项目文件树</span>
          </div>
          <button
            type="button"
            onClick={() => {
              setTreeMap({});
              setExpandedDirs({});
              void loadDir("");
            }}
            className="rounded-md p-1 hover:bg-[var(--hub-surface-hover)]"
            style={{ color: "var(--hub-text-muted)" }}
            title="刷新目录树"
          >
            <RefreshCw size={11} className={loadingTree ? "animate-spin" : ""} />
          </button>
        </div>
        {workDir && (
          <div className="mb-1.5 truncate font-mono text-[10px]" style={{ color: "var(--hub-text-muted)" }} title={workDir}>
            {workDir}
          </div>
        )}
        <div className="max-h-52 overflow-y-auto">{renderNodes("", 0)}</div>
      </section>

      {/* 2. Built-in Lightweight Project Terminal (Localhost Only) */}
      {directLoopback && (
        <section className="rounded-xl border p-2.5" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}>
          <div className="mb-1.5 flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold">
              <Terminal size={12} style={{ color: "var(--hub-accent)" }} />
              内置项目终端
            </span>
            <span className="text-[10px]" style={{ color: "var(--hub-text-muted)" }}>
              报错可一键交主理人修
            </span>
          </div>

          <div className="mb-1.5 flex flex-wrap gap-1">
            {QUICK_CMDS.map((q) => (
              <button
                key={q}
                type="button"
                disabled={runningCmd}
                onClick={() => void runCommand(q)}
                className="rounded-md border px-1.5 py-0.5 font-mono text-[10px] hover:bg-[var(--hub-surface-hover)] disabled:opacity-45"
                style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }}
              >
                {q}
              </button>
            ))}
          </div>

          <form
            className="flex gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              void runCommand();
            }}
          >
            <input
              value={cmdInput}
              onChange={(e) => setCmdInput(e.target.value)}
              placeholder="输入命令，如 npm test / python app.py…"
              className="min-w-0 flex-1 rounded-lg border px-2 py-1 font-mono text-[11px] outline-none"
              style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
            />
            <button
              type="submit"
              disabled={runningCmd || !cmdInput.trim()}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium text-white disabled:opacity-45"
              style={{ background: "var(--hub-accent)" }}
            >
              {runningCmd ? <Loader2 size={11} className="animate-spin" /> : <Play size={10} fill="currentColor" />}
              运行
            </button>
          </form>

          {lastResult && (
            <div className="mt-2 space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10.5px]">
                <span
                  className="font-semibold"
                  style={{ color: lastResult.ok ? "var(--hub-emerald)" : "var(--hub-danger)" }}
                >
                  {lastResult.ok ? `✅ PASS (exit 0 · ${lastResult.durationMs}ms)` : `❌ FAIL (exit ${lastResult.exitCode} · ${lastResult.durationMs}ms)`}
                </span>
                {!lastResult.ok && onSendErrorToCaptain && (
                  <button
                    type="button"
                    onClick={() =>
                      onSendErrorToCaptain(
                        `在项目目录运行 \`${lastResult.command}\` 失败（exit ${lastResult.exitCode}），请主理人拉起独立 Git 沙箱排查并修复，跑通该命令后再验收：\n\n\`\`\`\n${combinedOutput.slice(-2500)}\n\`\`\``
                      )
                    }
                    className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-medium text-white"
                    style={{ background: "var(--hub-danger)" }}
                  >
                    <Wrench size={10} />
                    把报错扔给主理人修
                  </button>
                )}
              </div>
              <pre
                className="max-h-44 overflow-auto whitespace-pre-wrap rounded-lg border p-2 font-mono text-[10px] leading-relaxed"
                style={{
                  borderColor: "var(--hub-border)",
                  background: "var(--hub-code-bg)",
                  color: "var(--hub-text-secondary)",
                }}
              >
                {combinedOutput || "（无输出）"}
              </pre>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
