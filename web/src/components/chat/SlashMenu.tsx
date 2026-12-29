import { BookOpen, FolderOpen, GitBranch, Globe, Terminal, Wrench, Zap } from "lucide-react";
import type { LocalSkill } from "../../api/client";

export interface SlashItem {
  id: string;
  command: string;
  label: string;
  description: string;
  kind: "command" | "skill";
  skill?: LocalSkill;
}

export const BUILTIN_SLASH_COMMANDS: SlashItem[] = [
  { id: "cmd:rule", command: "/规则 ", label: "/规则 <内容>", description: "快速追加一条规则到本项目 PROJECT_MEMORY.md", kind: "command" },
  { id: "cmd:files", command: "/文件", label: "/文件", description: "展开右侧项目文件与文档预览栏", kind: "command" },
  { id: "cmd:review", command: "/改动", label: "/改动", description: "展开右侧 Git 改动、Diff 与自动验证门禁", kind: "command" },
  { id: "cmd:terminal", command: "/终端", label: "/终端", description: "展开右侧实时流式项目终端", kind: "command" },
  { id: "cmd:power", command: "/电源", label: "/电源", description: "打开电源总闸切换国内干将与国外外脑", kind: "command" },
  { id: "cmd:ip", command: "/ip", label: "/ip", description: "检测当前电脑出口 IP 与纯净度", kind: "command" },
];

export function filterSlashItems(query: string, skills: LocalSkill[]): SlashItem[] {
  const q = query.replace(/^\//, "").trim().toLowerCase();
  const skillItems: SlashItem[] = skills.map((s) => ({
    id: `skill:${s.name}`,
    command: `/skill:${s.name}`,
    label: `/${s.name}`,
    description: s.description,
    kind: "skill",
    skill: s,
  }));
  const all = [...BUILTIN_SLASH_COMMANDS, ...skillItems];
  if (!q) return all;
  return all.filter(
    (item) =>
      item.label.toLowerCase().includes(q) ||
      item.command.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q)
  );
}

function CommandIcon({ id }: { id: string }) {
  if (id === "cmd:rule") return <BookOpen size={14} style={{ color: "var(--hub-accent)" }} />;
  if (id === "cmd:files") return <FolderOpen size={14} style={{ color: "var(--hub-accent)" }} />;
  if (id === "cmd:review") return <GitBranch size={14} style={{ color: "var(--hub-emerald)" }} />;
  if (id === "cmd:terminal") return <Terminal size={14} style={{ color: "var(--hub-accent)" }} />;
  if (id === "cmd:power") return <Zap size={14} style={{ color: "var(--hub-emerald)" }} />;
  if (id === "cmd:ip") return <Globe size={14} style={{ color: "var(--hub-emerald)" }} />;
  return <Wrench size={14} style={{ color: "var(--hub-text-secondary)" }} />;
}

export function SlashMenu({
  items,
  selectedIndex,
  onSelect,
}: {
  items: SlashItem[];
  selectedIndex: number;
  onSelect: (item: SlashItem) => void;
}) {
  if (items.length === 0) return null;

  return (
    <div
      className="absolute bottom-full left-0 right-0 z-30 mb-2 max-h-72 overflow-y-auto rounded-2xl border p-1.5"
      style={{
        borderColor: "var(--hub-border)",
        background: "var(--hub-surface)",
        boxShadow: "var(--hub-shadow-popover)",
      }}
    >
      <div className="px-2.5 py-1 text-[11px] font-medium" style={{ color: "var(--hub-text-muted)" }}>
        工作台命令与本机技能（↑↓ 选择 · Enter 确认）
      </div>
      {items.map((item, idx) => {
        const active = idx === selectedIndex;
        return (
          <button
            key={item.id}
            type="button"
            onMouseDown={(e) => {
              e.preventDefault();
              onSelect(item);
            }}
            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors"
            style={{ background: active ? "var(--hub-surface-hover)" : "transparent" }}
          >
            <span
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
              style={{ background: "var(--hub-surface-soft)" }}
            >
              <CommandIcon id={item.id} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="text-[13px] font-medium">{item.label}</span>
                {item.kind === "skill" && (
                  <span
                    className="rounded px-1.5 py-0.2 text-[10px]"
                    style={{ background: "var(--hub-accent-soft)", color: "var(--hub-accent)" }}
                  >
                    技能
                  </span>
                )}
              </div>
              <div className="truncate text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                {item.description}
              </div>
            </div>
          </button>
        );
      })}
    </div>
  );
}
