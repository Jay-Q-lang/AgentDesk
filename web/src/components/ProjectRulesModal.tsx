import { useCallback, useEffect, useState } from "react";
import { BookOpen, Loader2, Plus, RefreshCw, Save, X } from "lucide-react";
import { api } from "../api/client";

const RULE_TEMPLATES: Array<{ label: string; snippet: string }> = [
  { label: "+ 技术栈约束", snippet: "\n## 技术栈与运行环境\n- \n" },
  { label: "+ 代码风格", snippet: "\n## 代码与风格规范\n- \n" },
  { label: "+ 禁止修改", snippet: "\n## 禁止修改的文件 / 目录\n- \n" },
  { label: "+ 验收标准", snippet: "\n## 交付与验收标准\n- \n" },
];

export function ProjectRulesModal({
  open,
  workDir,
  projectName,
  refreshTick,
  onClose,
  onToast,
}: {
  open: boolean;
  workDir: string;
  projectName?: string;
  refreshTick?: number;
  onClose: () => void;
  onToast: (msg: string) => void;
}) {
  const [content, setContent] = useState("");
  const [initialContent, setInitialContent] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    if (!workDir) return;
    setLoading(true);
    try {
      const res = await api.getProjectMemory(workDir);
      setContent(res.content ?? "");
      setInitialContent(res.content ?? "");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "读取项目规则失败");
    } finally {
      setLoading(false);
    }
  }, [workDir, onToast]);

  useEffect(() => {
    if (!open || !workDir) return;
    void load();
  }, [open, workDir, refreshTick, load]);

  const handleSave = useCallback(async () => {
    if (!workDir || saving) return;
    setSaving(true);
    try {
      const res = await api.saveProjectMemory(workDir, content);
      setContent(res.content);
      setInitialContent(res.content);
      onToast("已保存项目规则（PROJECT_MEMORY.md），后续对话自动生效");
      onClose();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "保存项目规则失败");
    } finally {
      setSaving(false);
    }
  }, [workDir, content, saving, onToast, onClose]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, handleSave]);

  if (!open) return null;

  const dirty = content !== initialContent;
  const charCount = content.trim().length;
  const overLimit = charCount > 2500;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 backdrop-blur-[3px] md:p-6"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-[84vh] max-h-[680px] w-full max-w-[700px] flex-col overflow-hidden rounded-2xl border"
        style={{
          borderColor: "var(--hub-border)",
          background: "var(--hub-surface)",
          boxShadow: "var(--hub-shadow-popover)",
        }}
      >
        {/* Header */}
        <div
          className="flex items-start justify-between gap-3 border-b px-5 py-4"
          style={{ borderColor: "var(--hub-border-subtle)" }}
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <BookOpen size={16} style={{ color: "var(--hub-accent)" }} />
              <h2 className="truncate text-[15px] font-semibold">
                项目规则{projectName ? ` · ${projectName}` : ""}
              </h2>
              <span
                className="shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px]"
                style={{ background: "var(--hub-surface-soft)", color: "var(--hub-text-muted)" }}
              >
                PROJECT_MEMORY.md
              </span>
            </div>
            <div
              className="mt-1 truncate font-mono text-[11px]"
              style={{ color: "var(--hub-text-muted)" }}
              title={workDir}
            >
              {workDir}
            </div>
            <p className="mt-1 text-[11px]" style={{ color: "var(--hub-text-secondary)" }}>
              统一管理该项目的技术栈、代码规范、禁改区与踩坑记录；本目录下所有任务每轮都会自动注入前 2500 字。
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => void load()}
              disabled={loading}
              title="重新读取"
              className="rounded-lg p-1.5 hover:bg-[var(--hub-surface-hover)]"
              style={{ color: "var(--hub-text-muted)" }}
            >
              <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭"
              className="rounded-lg p-1.5 hover:bg-[var(--hub-surface-hover)]"
              style={{ color: "var(--hub-text-muted)" }}
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Quick insert templates */}
        <div
          className="flex flex-wrap items-center gap-1.5 border-b px-5 py-2"
          style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-surface-soft)" }}
        >
          <span className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
            快捷插入：
          </span>
          {RULE_TEMPLATES.map((tpl) => (
            <button
              key={tpl.label}
              type="button"
              onClick={() => setContent((prev) => (prev.trim() ? `${prev.trimEnd()}\n${tpl.snippet}` : tpl.snippet.trimStart()))}
              className="inline-flex items-center gap-0.5 rounded-lg border px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-[var(--hub-surface-hover)]"
              style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)", color: "var(--hub-text-secondary)" }}
            >
              <Plus size={10} />
              {tpl.label.replace(/^\+\s*/, "")}
            </button>
          ))}
        </div>

        {/* Editor Body */}
        <div className="min-h-0 flex-1 p-4">
          {loading ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs" style={{ color: "var(--hub-text-muted)" }}>
              <Loader2 size={14} className="animate-spin" />
              正在加载 PROJECT_MEMORY.md…
            </div>
          ) : (
            <textarea
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder={"# 项目规则与历史经验\n\n- 例如：本项目使用 TypeScript + React 19，严禁引入 jQuery\n- 例如：修改 API 后必须运行 npm test\n- 例如：不要改动 legacy/ 下的历史归档文件"}
              className="h-full w-full resize-none rounded-xl border p-3.5 font-mono text-[12.5px] leading-relaxed outline-none focus:border-[var(--hub-accent)]"
              style={{
                borderColor: "var(--hub-border)",
                background: "var(--hub-surface-soft)",
                color: "var(--hub-text)",
              }}
            />
          )}
        </div>

        {/* Footer */}
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-t px-5 py-3 text-xs"
          style={{ borderColor: "var(--hub-border-subtle)" }}
        >
          <div className="flex items-center gap-2 text-[11px]">
            <span
              className="tabular-nums font-medium"
              style={{ color: overLimit ? "var(--hub-warn)" : "var(--hub-text-muted)" }}
            >
              {charCount} / 2500 字{overLimit ? "（超出部分将自动截断）" : ""}
            </span>
            {dirty && (
              <span
                className="rounded-full px-2 py-0.5 text-[10px] font-medium"
                style={{ background: "var(--hub-warn-soft)", color: "var(--hub-warn)" }}
              >
                未保存
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border px-3.5 py-1.5 text-xs font-medium hover:bg-[var(--hub-surface-hover)]"
              style={{ borderColor: "var(--hub-border)", color: "var(--hub-text-secondary)" }}
            >
              取消
            </button>
            <button
              type="button"
              disabled={saving || loading}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1.5 rounded-xl px-4 py-1.5 text-xs font-medium text-white transition-opacity disabled:opacity-45"
              style={{ background: "var(--hub-accent)" }}
            >
              {saving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
              {saving ? "保存中…" : "保存规则 (Ctrl+S)"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
