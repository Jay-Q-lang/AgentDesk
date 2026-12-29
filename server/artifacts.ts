import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  ".superpowers",
  ".cache",
  "__pycache__",
  "data",
  "backup",
  "logs",
  "state",
]);
const FORBIDDEN_PATH_RE = /(?:^|[\\/])\.(?:claude|codex|gemini)(?:[\\/]|$)/i;
const MAX_SCAN_DEPTH = 6;
export const MAX_SCAN_ENTRIES = 5000;

export interface FileStatEntry {
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
}

export interface ChangedFile {
  path: string;
  name: string;
  size: number;
  mime: string;
}

export interface StoredUpload {
  path: string;
  name: string;
  size: number;
  mime: string;
}

const MIME_MAP: Record<string, string> = {
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
  ".ts": "text/typescript; charset=utf-8",
  ".tsx": "text/typescript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".jsx": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".ps1": "text/plain; charset=utf-8",
  ".cmd": "text/plain; charset=utf-8",
  ".sh": "text/plain; charset=utf-8",
  ".py": "text/x-python; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".flac": "audio/flac",
  ".webm": "audio/webm",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".pdf": "application/pdf",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export function guessMime(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return MIME_MAP[ext] ?? "application/octet-stream";
}

export function snapshotWorkDir(rootDir: string): Map<string, FileStatEntry> {
  const map = new Map<string, FileStatEntry>();
  if (!rootDir || !fs.existsSync(rootDir)) return map;
  let seen = 0;

  const walk = (dir: string, depth: number) => {
    if (depth > MAX_SCAN_DEPTH || seen >= MAX_SCAN_ENTRIES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (seen >= MAX_SCAN_ENTRIES) return;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile()) {
        if (entry.name.endsWith(".tmp")) continue;
        const full = path.join(dir, entry.name);
        try {
          const st = fs.statSync(full);
          seen += 1;
          map.set(full.toLowerCase(), {
            path: full,
            name: entry.name,
            size: st.size,
            mtimeMs: st.mtimeMs,
          });
        } catch {
          /* ignore transient file */
        }
      }
    }
  };

  walk(path.resolve(rootDir), 0);
  return map;
}

export function diffWorkDir(
  before: Map<string, FileStatEntry>,
  after: Map<string, FileStatEntry>
): ChangedFile[] {
  const changed: ChangedFile[] = [];
  for (const [key, entry] of after.entries()) {
    const prev = before.get(key);
    if (!prev || prev.size !== entry.size || Math.abs(prev.mtimeMs - entry.mtimeMs) >= 1) {
      changed.push({
        path: entry.path,
        name: entry.name,
        size: entry.size,
        mime: guessMime(entry.name),
      });
    }
  }
  return changed.sort((a, b) => a.name.localeCompare(b.name));
}

export function listRecentWorkFiles(rootDir: string, limit = 25): FileStatEntry[] {
  const snap = snapshotWorkDir(rootDir);
  return [...snap.values()].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
}

function normWin(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isWithin(candidate: string, root: string): boolean {
  const c = normWin(candidate);
  const r = normWin(root);
  if (c === r) return true;
  const prefix = r.endsWith(path.sep) ? r : `${r}${path.sep}`;
  return c.startsWith(prefix);
}

export function assertPathWithin(targetPath: string, allowedRoots: string[], forbiddenRoots: string[] = []): string {
  if (!targetPath || typeof targetPath !== "string") {
    throw new Error("文件路径无效");
  }
  const resolved = path.resolve(targetPath);
  const realTarget = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;

  if (FORBIDDEN_PATH_RE.test(resolved) || FORBIDDEN_PATH_RE.test(realTarget)) {
    throw new Error("禁止访问受保护的凭据目录");
  }
  for (const rawForbid of forbiddenRoots) {
    if (!rawForbid) continue;
    const rf = path.resolve(rawForbid);
    const realForbid = fs.existsSync(rf) ? fs.realpathSync(rf) : rf;
    if (isWithin(resolved, rf) || isWithin(realTarget, realForbid)) {
      throw new Error("禁止访问受保护的内部数据或备份目录");
    }
  }

  for (const rawRoot of allowedRoots) {
    if (!rawRoot) continue;
    const resolvedRoot = path.resolve(rawRoot);
    const realRoot = fs.existsSync(resolvedRoot) ? fs.realpathSync(resolvedRoot) : resolvedRoot;
    if (isWithin(resolved, resolvedRoot) && isWithin(realTarget, realRoot)) {
      return realTarget;
    }
  }
  throw new Error("禁止访问工作目录或当前会话范围之外的文件");
}

export function validateWorkDir(
  candidate: string,
  whitelist: string[],
  forbiddenRoots: string[] = []
): string {
  const safe = assertPathWithin(candidate, whitelist, forbiddenRoots);
  if (!fs.existsSync(safe) || !fs.statSync(safe).isDirectory()) {
    throw new Error("目标工作目录不存在或不是文件夹");
  }
  return safe;
}

function sanitizeFilename(raw: string): string {
  const base = path.basename(raw.replace(/\\/g, "/"));
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/^\.+/, "").trim();
  return cleaned.slice(0, 120) || `file-${Date.now()}`;
}

export function saveConversationUpload(
  uploadsRoot: string,
  conversationId: string,
  filename: string,
  bytes: Buffer
): StoredUpload {
  const safeConvId = conversationId.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeConvId) throw new Error("会话 ID 无效");
  const convDir = path.join(path.resolve(uploadsRoot), safeConvId);
  fs.mkdirSync(convDir, { recursive: true });
  const cleanName = sanitizeFilename(filename);
  const uniquePrefix = crypto.randomBytes(4).toString("hex");
  const fullPath = path.join(convDir, `${uniquePrefix}-${cleanName}`);
  fs.writeFileSync(fullPath, bytes);
  return {
    path: fullPath,
    name: cleanName,
    size: bytes.length,
    mime: guessMime(cleanName),
  };
}
