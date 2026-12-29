import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { AgentId } from "./types.ts";
import { killProcessTree } from "./adapters/windowsLaunch.ts";

export interface GitRepoInfo {
  isGitRepo: boolean;
  repoRoot: string | null;
  branch: string | null;
  hasCommits: boolean;
  dirty: boolean;
}

export interface CreatedWorktree {
  id: string;
  repoDir: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  agentId: AgentId;
  title: string;
  createdAt: string;
}

export interface DiffFileStat {
  path: string;
  status: "added" | "modified" | "deleted";
  additions: number;
  deletions: number;
}

export interface WorktreeDiffResult {
  clean: boolean;
  files: DiffFileStat[];
  totalAdditions: number;
  totalDeletions: number;
  rawDiff: string;
  truncated: boolean;
}

const MAX_DIFF_CHARS = 180_000;
const MAX_UNTRACKED_FILES = 30;
const MAX_UNTRACKED_BYTES = 128 * 1024;

function runGit(cwd: string, args: string[], timeoutMs = 20_000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      }
    );
  });
}

function slugify(text: string): string {
  const ascii = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return ascii || "task";
}

async function ensureGitIdentity(cwd: string): Promise<string[]> {
  const name = await runGit(cwd, ["config", "user.name"]);
  const email = await runGit(cwd, ["config", "user.email"]);
  const extra: string[] = [];
  if (!name.ok || !name.stdout.trim()) extra.push("-c", "user.name=OpenClaw Hub");
  if (!email.ok || !email.stdout.trim()) extra.push("-c", "user.email=hub@openclaw.local");
  return extra;
}

async function ensureWorktreesExcluded(repoRoot: string): Promise<void> {
  const res = await runGit(repoRoot, ["rev-parse", "--git-common-dir"]);
  if (!res.ok || !res.stdout.trim()) return;
  const commonDir = path.resolve(repoRoot, res.stdout.trim());
  const excludeFile = path.join(commonDir, "info", "exclude");
  try {
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
    const existing = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, "utf8") : "";
    if (!existing.includes(".hub-worktrees/")) {
      const sep = existing.endsWith("\n") || existing.length === 0 ? "" : "\n";
      fs.writeFileSync(excludeFile, `${existing}${sep}.hub-worktrees/\n`, "utf8");
    }
  } catch {
    /* ignore */
  }
}

export async function getGitStatusPorcelain(workDir: string): Promise<string | null> {
  if (!workDir || !fs.existsSync(workDir)) return null;
  const res = await runGit(workDir, ["status", "--porcelain"], 8_000);
  return res.ok ? res.stdout : null;
}

export async function inspectGitRepo(workDir: string): Promise<GitRepoInfo> {
  if (!workDir || !fs.existsSync(workDir)) {
    return { isGitRepo: false, repoRoot: null, branch: null, hasCommits: false, dirty: false };
  }
  const top = await runGit(workDir, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.stdout.trim()) {
    return { isGitRepo: false, repoRoot: null, branch: null, hasCommits: false, dirty: false };
  }
  const repoRoot = path.resolve(top.stdout.trim());
  const headCheck = await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  const hasCommits = headCheck.ok;
  let branch: string | null = null;
  const sym = await runGit(repoRoot, ["symbolic-ref", "--short", "HEAD"]);
  if (sym.ok && sym.stdout.trim()) {
    branch = sym.stdout.trim();
  } else if (hasCommits) {
    const rev = await runGit(repoRoot, ["rev-parse", "--short", "HEAD"]);
    if (rev.ok && rev.stdout.trim()) branch = rev.stdout.trim();
  }
  const st = await runGit(repoRoot, ["status", "--porcelain"]);
  const dirty = st.ok && st.stdout.trim().length > 0;
  return { isGitRepo: true, repoRoot, branch, hasCommits, dirty };
}

export async function initGitRepo(workDir: string): Promise<GitRepoInfo> {
  fs.mkdirSync(workDir, { recursive: true });
  const cur = await inspectGitRepo(workDir);
  if (!cur.isGitRepo) {
    const initRes = await runGit(workDir, ["init", "-b", "main"]);
    if (!initRes.ok) {
      const fallback = await runGit(workDir, ["init"]);
      if (!fallback.ok) throw new Error(`git init 失败: ${fallback.stderr.trim()}`);
    }
  }
  const info = await inspectGitRepo(workDir);
  const root = info.repoRoot || workDir;
  await ensureWorktreesExcluded(root);
  if (!info.hasCommits) {
    const entries = fs.readdirSync(root).filter((n) => n !== ".git" && n !== ".hub-worktrees");
    if (entries.length === 0) {
      fs.writeFileSync(path.join(root, ".gitkeep"), "", "utf8");
    }
    const idFlags = await ensureGitIdentity(root);
    await runGit(root, ["add", "-A"]);
    const commitRes = await runGit(root, [...idFlags, "commit", "-m", "chore: initial workspace snapshot"]);
    if (!commitRes.ok) {
      throw new Error(`初始化首次提交失败: ${commitRes.stderr.trim() || commitRes.stdout.trim()}`);
    }
  }
  return inspectGitRepo(root);
}

export async function createWorktree(opts: {
  repoDir: string;
  agentId: AgentId;
  title: string;
  baseBranch?: string;
}): Promise<CreatedWorktree> {
  const info = await inspectGitRepo(opts.repoDir);
  if (!info.isGitRepo || !info.repoRoot) {
    throw new Error("当前工作目录还不是 Git 仓库，请先点「一键初始化 Git 仓库」");
  }
  if (!info.hasCommits) {
    throw new Error("当前 Git 仓库还没有任何提交，请先完成首次提交");
  }
  const repoRoot = info.repoRoot;
  const baseBranch = opts.baseBranch?.trim() || info.branch || "HEAD";
  await ensureWorktreesExcluded(repoRoot);

  const shortId = crypto.randomBytes(3).toString("hex");
  const slug = slugify(opts.title);
  const folderName = `${opts.agentId}-${slug}-${shortId}`;
  const branch = `hub/${folderName}`;
  const worktreesBase = path.join(repoRoot, ".hub-worktrees");
  fs.mkdirSync(worktreesBase, { recursive: true });
  const worktreePath = path.join(worktreesBase, folderName);

  const res = await runGit(repoRoot, ["worktree", "add", "-b", branch, worktreePath, baseBranch]);
  if (!res.ok) {
    throw new Error(`创建 Git Worktree 沙箱失败: ${res.stderr.trim() || res.stdout.trim()}`);
  }
  return {
    id: crypto.randomUUID(),
    repoDir: repoRoot,
    worktreePath,
    branch,
    baseBranch,
    agentId: opts.agentId,
    title: opts.title.trim() || `${opts.agentId} 沙箱任务`,
    createdAt: new Date().toISOString(),
  };
}

function isProbablyBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export async function getWorktreeDiff(worktreePath: string, baseBranch: string): Promise<WorktreeDiffResult> {
  if (!fs.existsSync(worktreePath)) {
    return { clean: true, files: [], totalAdditions: 0, totalDeletions: 0, rawDiff: "", truncated: false };
  }

  // 1. Tracked diffs (committed + uncommitted) vs baseBranch
  const [diffRes, nameStatusRes, numstatRes, untrackedRes] = await Promise.all([
    runGit(worktreePath, ["diff", "--no-ext-diff", "--no-color", baseBranch]),
    runGit(worktreePath, ["diff", "--name-status", baseBranch]),
    runGit(worktreePath, ["diff", "--numstat", baseBranch]),
    runGit(worktreePath, ["ls-files", "--others", "--exclude-standard"]),
  ]);

  const statusByPath = new Map<string, "added" | "modified" | "deleted">();
  for (const line of nameStatusRes.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split("\t");
    const code = parts[0]?.[0] ?? "M";
    const filePath = parts[parts.length - 1];
    if (!filePath) continue;
    statusByPath.set(filePath, code === "A" ? "added" : code === "D" ? "deleted" : "modified");
  }

  const files: DiffFileStat[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const line of numstatRes.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split("\t");
    if (parts.length < 3) continue;
    const add = parts[0] === "-" ? 0 : Number(parts[0]) || 0;
    const del = parts[1] === "-" ? 0 : Number(parts[1]) || 0;
    const filePath = parts.slice(2).join("\t");
    totalAdditions += add;
    totalDeletions += del;
    files.push({
      path: filePath,
      status: statusByPath.get(filePath) ?? "modified",
      additions: add,
      deletions: del,
    });
  }

  let rawDiff = diffRes.stdout || "";

  // 2. Include untracked new files cleanly as synthetic unified diff blocks
  const untracked = untrackedRes.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith(".hub-worktrees/"))
    .slice(0, MAX_UNTRACKED_FILES);

  for (const rel of untracked) {
    const abs = path.join(worktreePath, rel);
    try {
      const st = fs.statSync(abs);
      if (!st.isFile()) continue;
      if (st.size > MAX_UNTRACKED_BYTES) {
        files.push({ path: rel, status: "added", additions: 0, deletions: 0 });
        rawDiff += `\ndiff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,1 @@\n+[新文件过大 (${Math.round(st.size / 1024)} KB)，省略逐行预览]\n`;
        continue;
      }
      const buf = fs.readFileSync(abs);
      if (isProbablyBinary(buf)) {
        files.push({ path: rel, status: "added", additions: 0, deletions: 0 });
        rawDiff += `\ndiff --git a/${rel} b/${rel}\nnew file mode 100644\nBinary files /dev/null and b/${rel} differ\n`;
        continue;
      }
      const lines = buf.toString("utf8").replace(/\r\n/g, "\n").split("\n");
      if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      const count = lines.length;
      totalAdditions += count;
      files.push({ path: rel, status: "added", additions: count, deletions: 0 });
      const body = lines.map((l) => `+${l}`).join("\n");
      rawDiff += `${rawDiff && !rawDiff.endsWith("\n") ? "\n" : ""}diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${count} @@\n${body}\n`;
    } catch {
      /* skip unreadable file */
    }
  }

  let truncated = false;
  if (rawDiff.length > MAX_DIFF_CHARS) {
    rawDiff = `${rawDiff.slice(0, MAX_DIFF_CHARS)}\n... [Diff 过长，已截断前 ${Math.round(MAX_DIFF_CHARS / 1000)}K 字符]\n`;
    truncated = true;
  }

  return {
    clean: files.length === 0,
    files,
    totalAdditions,
    totalDeletions,
    rawDiff,
    truncated,
  };
}

export async function mergeWorktree(opts: {
  repoDir: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  commitMessage?: string;
}): Promise<{ ok: boolean; conflict?: boolean; error?: string; commitHash?: string }> {
  if (!fs.existsSync(opts.worktreePath)) {
    return { ok: false, error: "沙箱目录已不存在，无法合并" };
  }
  const idFlags = await ensureGitIdentity(opts.worktreePath);
  const wtStatus = await runGit(opts.worktreePath, ["status", "--porcelain"]);
  if (wtStatus.ok && wtStatus.stdout.trim()) {
    await runGit(opts.worktreePath, ["add", "-A"]);
    const msg = opts.commitMessage?.trim() || `feat: merge worktree ${opts.branch}`;
    const cRes = await runGit(opts.worktreePath, [...idFlags, "commit", "-m", msg]);
    if (!cRes.ok && !/nothing to commit/i.test(cRes.stdout + cRes.stderr)) {
      return { ok: false, error: `提交沙箱改动失败: ${cRes.stderr.trim() || cRes.stdout.trim()}` };
    }
  }

  // Ensure main repo is on baseBranch
  const mainInfo = await inspectGitRepo(opts.repoDir);
  if (mainInfo.branch && opts.baseBranch && mainInfo.branch !== opts.baseBranch) {
    if (mainInfo.dirty) {
      return {
        ok: false,
        error: `主仓库当前在分支 ${mainInfo.branch} 且有未提交改动，请先切回 ${opts.baseBranch} 或暂存改动后再合并`,
      };
    }
    const co = await runGit(opts.repoDir, ["checkout", opts.baseBranch]);
    if (!co.ok) {
      return { ok: false, error: `切换主仓库到 ${opts.baseBranch} 失败: ${co.stderr.trim()}` };
    }
  }

  const mergeMsg = opts.commitMessage?.trim() || `Merge ${opts.branch} into ${opts.baseBranch}`;
  const mRes = await runGit(opts.repoDir, [...idFlags, "merge", "--no-ff", opts.branch, "-m", mergeMsg]);
  if (!mRes.ok) {
    await runGit(opts.repoDir, ["merge", "--abort"]);
    const detail = (mRes.stderr || mRes.stdout).trim();
    return {
      ok: false,
      conflict: /conflict/i.test(detail),
      error: `合并冲突或失败（已自动安全回滚，主干未受影响）：${detail.slice(0, 300)}`,
    };
  }

  const hashRes = await runGit(opts.repoDir, ["rev-parse", "--short", "HEAD"]);
  await discardWorktree({ repoDir: opts.repoDir, worktreePath: opts.worktreePath, branch: opts.branch });
  return { ok: true, commitHash: hashRes.stdout.trim() || undefined };
}

export async function discardWorktree(opts: {
  repoDir: string;
  worktreePath: string;
  branch: string;
}): Promise<void> {
  await runGit(opts.repoDir, ["worktree", "remove", "--force", opts.worktreePath]);
  if (fs.existsSync(opts.worktreePath)) {
    try {
      fs.rmSync(opts.worktreePath, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  try {
    const parentDir = path.dirname(path.resolve(opts.worktreePath));
    if (path.basename(parentDir) === ".hub-worktrees" && fs.existsSync(parentDir)) {
      if (fs.readdirSync(parentDir).length === 0) {
        fs.rmdirSync(parentDir);
      }
    }
  } catch {
    /* ignore */
  }
  await runGit(opts.repoDir, ["worktree", "prune"]);
  await runGit(opts.repoDir, ["branch", "-D", opts.branch]);
}

export interface ShellCommandResult {
  ok: boolean;
  exitCode: number;
  command: string;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

const MAX_SHELL_OUTPUT = 24_000;

export function runShellCommand(cwd: string, command: string, timeoutMs = 60_000): Promise<ShellCommandResult> {
  const cleanCmd = command.trim();
  const started = Date.now();
  return new Promise((resolve) => {
    if (!cleanCmd) {
      resolve({ ok: false, exitCode: 1, command: "", stdout: "", stderr: "命令不能为空", durationMs: 0, timedOut: false });
      return;
    }
    const isWin = process.platform === "win32";
    const bin = isWin ? "powershell.exe" : "sh";
    const args = isWin
      ? ["-NoProfile", "-Command", `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${cleanCmd}`]
      : ["-lc", cleanCmd];
    const child = spawn(bin, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      const code = timedOut ? 124 : (exitCode ?? 1);
      resolve({
        ok: !timedOut && code === 0,
        exitCode: code,
        command: cleanCmd,
        stdout: stdout.slice(-MAX_SHELL_OUTPUT),
        stderr: stderr.slice(-MAX_SHELL_OUTPUT),
        durationMs,
        timedOut,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      finish(124);
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = (stdout + chunk.toString("utf8")).slice(-(MAX_SHELL_OUTPUT * 2));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-(MAX_SHELL_OUTPUT * 2));
    });
    child.on("error", (err) => {
      stderr += `\n${err.message}`;
      finish(1);
    });
    child.on("close", (code) => finish(code));
  });
}
