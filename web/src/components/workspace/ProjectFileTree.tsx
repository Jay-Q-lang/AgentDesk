import { useCallback, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Folder, FolderOpen, RefreshCw } from "lucide-react";
import type { Artifact } from "../../../../server/types";
import { api, type FileTreeEntry } from "../../api/client";
import { CompactFileIcon } from "../chat/AttachmentChip";

export function ProjectFileTree({
  conversationId,
  workDir,
  onOpenArtifact,
  onToast,
}: {
  conversationId: string;
  workDir?: string;
  onOpenArtifact: (art: Artifact) => void;
  onToast: (msg: string) => void;
}) {
  const [treeMap, setTreeMap] = useState<Record<string, FileTreeEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingTree, setLoadingTree] = useState(false);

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

  const renderNodes = (relDir: string, depth: number) => {
    const entries = treeMap[relDir] ?? [];
    if (entries.length === 0 && depth === 0 && !loadingTree) {
      return (
        <p className="px-2 py-2.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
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
                <span className="shrink-0">
                  <CompactFileIcon name={entry.name} size={12} />
                </span>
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

  return (
    <section
      className="rounded-xl border p-2.5"
      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <FolderOpen size={13} style={{ color: "var(--hub-accent)" }} />
          <span className="truncate text-[11.5px] font-semibold">项目文件树</span>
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
        <div
          className="mb-1.5 truncate font-mono text-[10px]"
          style={{ color: "var(--hub-text-muted)" }}
          title={workDir}
        >
          {workDir}
        </div>
      )}
      <div className="max-h-64 overflow-y-auto">{renderNodes("", 0)}</div>
    </section>
  );
}
