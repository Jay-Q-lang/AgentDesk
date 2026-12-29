import fs from "node:fs";
import path from "node:path";
import { classifyFileKind, estimateTokens, parseLocalFile } from "./docParser.ts";
import type { AgentId, ContextPackFileEntry, ContextPackSnapshot, ParsedDocKind } from "./types.ts";

export interface ScannedProjectFile {
  relativePath: string;
  absPath: string;
  name: string;
  ext: string;
  kind: ParsedDocKind;
  size: number;
  mtimeMs: number;
}

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".hub-worktrees",
  "dist",
  "build",
  ".next",
  "__pycache__",
  ".venv",
  "target",
  "coverage",
]);

const RICH_DOC_KINDS = new Set<ParsedDocKind>(["pptx", "docx", "pdf", "xlsx"]);

function toPosixRelative(rootDir: string, absPath: string): string {
  return path.relative(rootDir, absPath).replace(/\\/g, "/");
}

function isPathInsideRoot(rootDir: string, candidateAbs: string): boolean {
  const normRoot = path.resolve(rootDir);
  const normCandidate = path.resolve(candidateAbs);
  if (process.platform === "win32") {
    const r = normRoot.toLowerCase();
    const c = normCandidate.toLowerCase();
    return c === r || c.startsWith(`${r}${path.sep}`);
  }
  return normCandidate === normRoot || normCandidate.startsWith(`${normRoot}${path.sep}`);
}

function resolveSafeFileInsideRoot(rootDir: string, relOrPath: string): string | null {
  if (!relOrPath || relOrPath.includes("\0")) return null;
  const resolvedRoot = path.resolve(rootDir);
  const normalizedInput = relOrPath.replace(/\\/g, "/").trim();
  if (!normalizedInput) return null;

  // Reject absolute paths pointing outside rootDir or raw traversal segments
  const candidate = path.resolve(resolvedRoot, normalizedInput);
  if (!isPathInsideRoot(resolvedRoot, candidate) || candidate === resolvedRoot) {
    return null;
  }

  // Also verify realpath when existing to block symlink escapes
  try {
    const realRoot = fs.realpathSync(resolvedRoot);
    const realCandidate = fs.realpathSync(candidate);
    if (!isPathInsideRoot(realRoot, realCandidate) || realCandidate === realRoot) {
      return null;
    }
    const stat = fs.statSync(realCandidate);
    if (!stat.isFile()) return null;
    return candidate;
  } catch {
    return null;
  }
}

function fileSortPriority(file: ScannedProjectFile): number {
  if (RICH_DOC_KINDS.has(file.kind)) return 0;
  if (/^readme(\.|$)/i.test(file.name)) return 1;
  if (file.kind === "text") return 2;
  if (file.kind === "image") return 3;
  return 4;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function scanProjectFiles(
  workDir: string,
  opts?: { maxFiles?: number; maxDepth?: number }
): ScannedProjectFile[] {
  const maxFiles = Math.max(1, opts?.maxFiles ?? 120);
  const maxDepth = Math.max(0, opts?.maxDepth ?? 5);
  const rootDir = path.resolve(workDir);

  if (!fs.existsSync(rootDir)) return [];
  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(rootDir);
  } catch {
    return [];
  }
  if (!rootStat.isDirectory()) return [];

  let realRoot = rootDir;
  try {
    realRoot = fs.realpathSync(rootDir);
  } catch {
    // keep rootDir
  }

  const results: ScannedProjectFile[] = [];
  const rawScanCap = Math.max(maxFiles * 8, 1200);

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || results.length >= rawScanCap) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (results.length >= rawScanCap) break;
      const name = entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue;
        walk(path.join(dir, name), depth + 1);
        continue;
      }

      if (entry.isSymbolicLink()) continue;
      if (!entry.isFile()) continue;

      const absPath = path.join(dir, name);
      if (!isPathInsideRoot(rootDir, absPath)) continue;

      try {
        const realAbs = fs.realpathSync(absPath);
        if (!isPathInsideRoot(realRoot, realAbs)) continue;
        const stat = fs.statSync(absPath);
        if (!stat.isFile()) continue;
        const ext = path.extname(name).toLowerCase();
        results.push({
          relativePath: toPosixRelative(rootDir, absPath),
          absPath,
          name,
          ext,
          kind: classifyFileKind(absPath),
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      } catch {
        // skip unreadable file
      }
    }
  };

  walk(rootDir, 0);

  results.sort((a, b) => {
    const pa = fileSortPriority(a);
    const pb = fileSortPriority(b);
    if (pa !== pb) return pa - pb;
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.relativePath.localeCompare(b.relativePath);
  });

  return results.slice(0, maxFiles);
}

export function buildContextPack(
  workDir: string,
  opts?: { selectedPaths?: string[]; maxChars?: number; perFileMaxChars?: number }
): ContextPackSnapshot {
  const rootDir = path.resolve(workDir);
  const maxChars = Math.max(400, opts?.maxChars ?? 12000);
  const perFileMaxChars = Math.max(200, opts?.perFileMaxChars ?? 4500);
  const scanned = scanProjectFiles(rootDir);

  const byRel = new Map<string, ScannedProjectFile>();
  for (const item of scanned) {
    byRel.set(item.relativePath, item);
  }

  const explicitMode = Array.isArray(opts?.selectedPaths) && opts.selectedPaths.length > 0;
  const candidateFiles: ScannedProjectFile[] = [];
  const seenRel = new Set<string>();

  if (explicitMode) {
    for (const rawPath of opts!.selectedPaths!) {
      const safeAbs = resolveSafeFileInsideRoot(rootDir, rawPath);
      if (!safeAbs) continue;
      const rel = toPosixRelative(rootDir, safeAbs);
      if (seenRel.has(rel)) continue;
      seenRel.add(rel);

      const existing = byRel.get(rel);
      if (existing) {
        candidateFiles.push(existing);
      } else {
        try {
          const stat = fs.statSync(safeAbs);
          const name = path.basename(safeAbs);
          const item: ScannedProjectFile = {
            relativePath: rel,
            absPath: safeAbs,
            name,
            ext: path.extname(name).toLowerCase(),
            kind: classifyFileKind(safeAbs),
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          };
          byRel.set(rel, item);
          candidateFiles.push(item);
        } catch {
          // ignore unreadable
        }
      }
    }
  } else {
    // Smart auto-pick: docs (pptx/docx/pdf/xlsx) -> README -> recent text/code -> images
    for (const item of scanned) {
      if (item.kind === "binary") continue;
      candidateFiles.push(item);
    }
  }

  // Build compact directory tree header (up to 60 files)
  const listedFiles = Array.from(byRel.values());
  const headerLines: string[] = [`【项目目录清单（共 ${listedFiles.length} 个文件）】`];
  const maxListed = 60;
  for (const item of listedFiles.slice(0, maxListed)) {
    headerLines.push(`- ${item.relativePath} (${formatByteSize(item.size)}, ${item.kind})`);
  }
  if (listedFiles.length > maxListed) {
    headerLines.push(`- ... 其余 ${listedFiles.length - maxListed} 个文件已省略`);
  }
  let headerText = headerLines.join("\n");
  let truncated = false;

  if (headerText.length > Math.floor(maxChars * 0.45)) {
    const allowedHeader = Math.max(120, Math.floor(maxChars * 0.45) - 24);
    headerText = `${headerText.slice(0, allowedHeader)}\n...（目录清单已截断）`;
    truncated = true;
  }

  const entryMap = new Map<string, ContextPackFileEntry>();
  for (const item of listedFiles) {
    entryMap.set(item.relativePath, {
      relativePath: item.relativePath,
      name: item.name,
      ext: item.ext,
      kind: item.kind,
      size: item.size,
      mtimeMs: item.mtimeMs,
      included: false,
      chars: 0,
    });
  }

  const sections: string[] = [headerText];
  let currentLen = headerText.length;
  let includedCount = 0;
  const includedPaths: string[] = [];

  for (const file of candidateFiles) {
    const remaining = maxChars - currentLen;
    if (remaining < 120) {
      truncated = true;
      break;
    }

    const sectionOverhead = 48 + file.relativePath.length;
    const bodyBudget = Math.min(perFileMaxChars, Math.max(80, remaining - sectionOverhead));
    const parsed = parseLocalFile(file.absPath, { maxChars: bodyBudget });

    let body = parsed.text;
    if (!body && parsed.warning) {
      body = `[提示] ${parsed.warning}`;
    } else if (body && parsed.warning) {
      body = `[提示] ${parsed.warning}\n${body}`;
    } else if (!body) {
      body = "（空文件）";
    }

    let section = `=== 文件：${file.relativePath}（${parsed.summary}）===\n${body}`;
    const sepLen = 2; // "\n\n"
    if (currentLen + sepLen + section.length > maxChars) {
      const allowedSection = maxChars - currentLen - sepLen;
      if (allowedSection < 80) {
        truncated = true;
        break;
      }
      const suffix = "\n...（已达资料包字数上限）";
      section = `${section.slice(0, Math.max(0, allowedSection - suffix.length))}${suffix}`;
      truncated = true;
    }

    if (parsed.truncated) {
      truncated = true;
    }

    sections.push(section);
    currentLen += sepLen + section.length;
    includedCount += 1;
    includedPaths.push(file.relativePath);

    const entry = entryMap.get(file.relativePath);
    if (entry) {
      entry.included = true;
      entry.chars = body.length;
      entry.summary = parsed.summary;
      if (parsed.warning) entry.warning = parsed.warning;
    }
  }

  let packText = sections.join("\n\n");
  if (packText.length > maxChars) {
    const suffix = "\n...（已截断）";
    packText = `${packText.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
    truncated = true;
  }

  const files = Array.from(entryMap.values());
  const totalChars = packText.length;

  return {
    workDir: rootDir,
    generatedAt: new Date().toISOString(),
    selectedPaths: includedPaths,
    totalFilesScanned: listedFiles.length,
    includedCount,
    totalChars,
    estimatedTokens: estimateTokens(packText),
    maxChars,
    truncated,
    briefText: null,
    briefGeneratedBy: null,
    files,
    packText,
  };
}

export function buildOneShotBriefPrompt(pack: ContextPackSnapshot, userGoal?: string): string {
  const goalBlock = userGoal?.trim()
    ? `用户当前目标：\n${userGoal.trim()}\n\n`
    : "";

  return [
    "你是高信息密度技术文档压缩专家。请将下方由本地 0 额度提取的项目资料包压缩为一份 **不超过 2200 字** 的超浓缩「1 发简报」，用于直接喂给国外顶级大模型（Gemini / Claude / ChatGPT / Grok）一次看懂并立刻产出高质量方案或代码。",
    "",
    "必须严格遵守以下要求：",
    "1. 保留所有硬性要求、约束条件、评分标准与验收清单，绝不遗漏细节。",
    "2. 若包含 PPT / Word / PDF，逐页或逐节保留核心指令、关键指标、表格结论与备注要求。",
    "3. 保留所有精确文件路径、核心目录结构、数据列名/字段类型、接口契约与可执行命令。",
    "4. 零寒暄、零废话、零重复，不编造资料包中未出现的内容；若发现某文件解析受限或缺失信息，用 1 句话显式标出。",
    "5. 使用结构化 Markdown 输出（项目概况 / 硬性要求与验收 / 关键文档要点 / 关键代码与数据结构 / 待确认风险）。",
    "",
    goalBlock +
      `资料包元信息：目录 ${pack.workDir} | 已收录 ${pack.includedCount}/${pack.totalFilesScanned} 个文件 | 约 ${pack.estimatedTokens} tokens`,
    "",
    "=== 原始项目资料包开始 ===",
    pack.packText,
    "=== 原始项目资料包结束 ===",
  ].join("\n");
}

interface PersistedContextPackStore {
  version: number;
  items: Record<string, ContextPackSnapshot>;
}

export class ContextPackManager {
  private readonly storePath: string | null;
  private readonly maxEntries: number;
  private readonly packs = new Map<string, ContextPackSnapshot>();
  private readonly autoCache = new Map<
    string,
    {
      sig: string;
      richDocCount: number;
      fullRichPack: ContextPackSnapshot | null;
      directInjection: string;
      manifestOnly: string;
    }
  >();
  private readonly autoBriefBySig = new Map<string, { briefText: string; agentId: AgentId }>();

  constructor(opts?: { storePath?: string; maxEntries?: number }) {
    this.storePath = opts?.storePath ? path.resolve(opts.storePath) : null;
    this.maxEntries = Math.max(1, opts?.maxEntries ?? 50);
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!this.storePath || !fs.existsSync(this.storePath)) return;
    try {
      const raw = fs.readFileSync(this.storePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedContextPackStore | Record<string, ContextPackSnapshot>;
      const items =
        parsed && typeof parsed === "object" && "items" in parsed && parsed.items && typeof parsed.items === "object"
          ? (parsed.items as Record<string, ContextPackSnapshot>)
          : (parsed as Record<string, ContextPackSnapshot>);
      for (const [convId, snap] of Object.entries(items)) {
        if (snap && typeof snap === "object" && typeof snap.packText === "string") {
          this.packs.set(convId, snap);
        }
      }
      this.pruneOverflow();
    } catch {
      // Ignore corrupt store file and start clean
    }
  }

  private pruneOverflow(): void {
    if (this.packs.size <= this.maxEntries) return;
    const entries = Array.from(this.packs.entries()).sort((a, b) => {
      const ta = Date.parse(a[1].generatedAt || "") || 0;
      const tb = Date.parse(b[1].generatedAt || "") || 0;
      return ta - tb;
    });
    const toRemove = entries.length - this.maxEntries;
    for (let i = 0; i < toRemove; i += 1) {
      this.packs.delete(entries[i][0]);
    }
  }

  private persistToDisk(): void {
    if (!this.storePath) return;
    this.pruneOverflow();
    try {
      const dir = path.dirname(this.storePath);
      fs.mkdirSync(dir, { recursive: true });
      const payload: PersistedContextPackStore = {
        version: 1,
        items: Object.fromEntries(this.packs.entries()),
      };
      const tmpPath = `${this.storePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
      fs.renameSync(tmpPath, this.storePath);
    } catch {
      // Ignore transient disk persistence errors
    }
  }

  get(conversationId: string): ContextPackSnapshot | null {
    return this.packs.get(conversationId) ?? null;
  }

  set(conversationId: string, snapshot: ContextPackSnapshot): ContextPackSnapshot {
    this.packs.delete(conversationId);
    this.packs.set(conversationId, snapshot);
    this.persistToDisk();
    return snapshot;
  }

  setBrief(conversationId: string, briefText: string, agentId: AgentId): ContextPackSnapshot | null {
    const existing = this.packs.get(conversationId);
    if (!existing) return null;
    const updated: ContextPackSnapshot = {
      ...existing,
      briefText: briefText.trim(),
      briefGeneratedBy: agentId,
    };
    this.packs.set(conversationId, updated);
    this.persistToDisk();
    return updated;
  }

  clear(conversationId: string): boolean {
    const removed = this.packs.delete(conversationId);
    if (removed) this.persistToDisk();
    return removed;
  }

  getPromptInjection(
    conversationId: string,
    workDir?: string,
    opts?: { autoScanDocs?: boolean }
  ): string {
    const pinned = this.packs.get(conversationId);
    if (pinned) {
      const hasBrief = Boolean(pinned.briefText && pinned.briefText.trim().length > 0);
      const body = hasBrief ? pinned.briefText!.trim() : pinned.packText;
      const modeNote = hasBrief
        ? `（已由 ${pinned.briefGeneratedBy ?? "本地助手"} 压缩为 1 发简报，原资料包收录 ${pinned.includedCount}/${pinned.totalFilesScanned} 个文件）`
        : `（已收录 ${pinned.includedCount}/${pinned.totalFilesScanned} 个文件，约 ${pinned.estimatedTokens} tokens）`;
      return [
        "=== 📦 项目资料包（本地 0 额度提取，严禁猜测未提及内容）===",
        `工作目录：${pinned.workDir} ${modeNote}`,
        body,
        "=== 📦 项目资料包结束 ===",
      ].join("\n");
    }

    if (opts?.autoScanDocs && workDir) {
      const inspected = this.inspectAutoFolder(workDir);
      if (inspected.directInjection) {
        return inspected.directInjection;
      }
    }

    return "";
  }

  inspectAutoFolder(workDir?: string): {
    sig: string;
    richDocCount: number;
    fullRichPack: ContextPackSnapshot | null;
    directInjection: string;
    manifestOnly: string;
  } {
    if (!workDir || !fs.existsSync(workDir)) {
      return { sig: "", richDocCount: 0, fullRichPack: null, directInjection: "", manifestOnly: "" };
    }
    const scanned = scanProjectFiles(workDir, { maxFiles: 80, maxDepth: 4 });
    if (scanned.length === 0) {
      return { sig: "", richDocCount: 0, fullRichPack: null, directInjection: "", manifestOnly: "" };
    }
    const sig =
      `${path.resolve(workDir)}|` +
      scanned
        .slice(0, 45)
        .map((f) => `${f.relativePath}:${f.size}:${Math.floor(f.mtimeMs)}`)
        .join(",");

    const cached = this.autoCache.get(workDir);
    if (cached && cached.sig === sig) {
      return cached;
    }

    const manifestLines = scanned
      .slice(0, 35)
      .map((f) => `- ${f.relativePath} (${f.kind}, ${formatByteSize(f.size)})`);
    if (scanned.length > 35) {
      manifestLines.push(`- ... 另有 ${scanned.length - 35} 个文件`);
    }
    const manifestOnly = [
      `【绑定项目目录清单：${workDir}（共 ${scanned.length} 个文件）】`,
      ...manifestLines,
    ].join("\n");

    const richDocs = scanned.filter((f) => RICH_DOC_KINDS.has(f.kind));
    let fullRichPack: ContextPackSnapshot | null = null;
    let directInjection = "";

    if (richDocs.length > 0) {
      const richPaths = richDocs.map((d) => d.relativePath);
      const directPack = buildContextPack(workDir, {
        selectedPaths: richPaths,
        maxChars: 6500,
        perFileMaxChars: 3200,
      });
      if (directPack.includedCount > 0) {
        directInjection = [
          "=== 📦 项目资料包（本地 0 额度提取，严禁猜测未提及内容）===",
          `工作目录：${directPack.workDir}（自动发现并提取 ${directPack.includedCount} 份本地文档，约 ${directPack.estimatedTokens} tokens）`,
          directPack.packText,
          "=== 📦 项目资料包结束 ===",
        ].join("\n");
      }
      // Build full rich pack if directPack truncated or large, for optional 1-shot domestic condensation
      fullRichPack = directPack.truncated
        ? buildContextPack(workDir, {
            selectedPaths: richPaths,
            maxChars: 16000,
            perFileMaxChars: 6500,
          })
        : directPack;
    }

    const entry = {
      sig,
      richDocCount: richDocs.length,
      fullRichPack,
      directInjection,
      manifestOnly,
    };
    if (this.autoCache.size > 30) {
      const oldestKey = this.autoCache.keys().next().value;
      if (oldestKey) this.autoCache.delete(oldestKey);
    }
    this.autoCache.set(workDir, entry);
    return entry;
  }

  getAutoBrief(sig: string): { briefText: string; agentId: AgentId } | null {
    return sig ? this.autoBriefBySig.get(sig) ?? null : null;
  }

  setAutoBrief(sig: string, briefText: string, agentId: AgentId): void {
    if (!sig || !briefText.trim()) return;
    if (this.autoBriefBySig.size > 40) {
      const first = this.autoBriefBySig.keys().next().value;
      if (first) this.autoBriefBySig.delete(first);
    }
    this.autoBriefBySig.set(sig, { briefText: briefText.trim(), agentId });
  }

  getAutoContextForTurn(opts: {
    conversationId: string;
    workDir?: string;
    isForeignBrain: boolean;
    isIncrementalDomestic: boolean;
  }): string {
    const pinned = this.getPromptInjection(opts.conversationId);
    if (pinned) return pinned;

    const inspected = this.inspectAutoFolder(opts.workDir);
    if (!inspected.sig) return "";

    if (opts.isForeignBrain && inspected.sig) {
      const cachedBrief = this.autoBriefBySig.get(inspected.sig);
      if (cachedBrief) {
        return [
          "=== 📦 项目资料包（本地 0 额度提取 + 国内干将预浓缩 1 发简报）===",
          inspected.manifestOnly,
          "",
          `[预浓缩高密度简报 · 由 ${cachedBrief.agentId} 提炼]`,
          cachedBrief.briefText,
          "=== 📦 项目资料包结束 ===",
        ].join("\n");
      }
    }

    if (inspected.directInjection) {
      // Avoid re-pasting 6k chars on every incremental warm-session turn for domestic CLIs
      if (opts.isIncrementalDomestic) return "";
      return inspected.directInjection;
    }

    if (opts.isForeignBrain) {
      return inspected.manifestOnly;
    }

    return "";
  }
}
