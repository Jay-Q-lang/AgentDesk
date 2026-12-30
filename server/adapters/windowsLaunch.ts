import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SANDBOX_CODEX_HOME = "D:\\work\\openclaw-hub\\state\\sandbox-home\\.codex";

export interface LaunchSpec {
  program: string;
  preArgs: string[];
}

/**
 * Safely parses npm cmd-shim `.cmd` files so we spawn Node directly without `cmd.exe`
 * (preventing quote/newline corruption and shell injection).
 */
export function parseCmdShim(text: string, shimDir: string): LaunchSpec | null {
  const lines = text.split(/\r?\n/);
  const targetLine = [...lines].reverse().find((l) => /%\*\s*$/.test(l));
  if (!targetLine) return null;

  const beforeArgs = targetLine.replace(/%\*\s*$/, "");
  const progIdx = beforeArgs.indexOf('"%_prog%"');
  const viaNode = progIdx >= 0;
  const body = viaNode ? beforeArgs.slice(progIdx + '"%_prog%"'.length) : beforeArgs;

  const tokens: string[] = [];
  const regex = /"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(body)) !== null) {
    const raw = m[1] ?? m[2];
    if (!raw) continue;
    const resolved = raw.replace(/%dp0%/gi, `${shimDir}${path.win32.sep}`).replace(/\\\\+/g, "\\");
    tokens.push(path.win32.normalize(resolved));
  }

  if (viaNode) {
    if (tokens.length === 0) return null;
    return { program: process.execPath, preArgs: tokens };
  }
  if (tokens.length === 0) return null;
  return { program: tokens[0], preArgs: tokens.slice(1) };
}

export function resolveLaunchSpec(binPath: string, args: string[]): { cmd: string; args: string[] } {
  const ext = path.extname(binPath).toLowerCase();
  if (ext === ".cmd" || ext === ".bat") {
    const raw = fs.readFileSync(binPath, "utf8");
    const parsed = parseCmdShim(raw, path.dirname(binPath));
    if (!parsed) {
      throw new Error(`无法安全解析 Windows 命令包装文件：${binPath}`);
    }
    return { cmd: parsed.program, args: [...parsed.preArgs, ...args] };
  }
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    return { cmd: process.execPath, args: [binPath, ...args] };
  }
  return { cmd: binPath, args };
}

/**
 * Builds child process env for domestic CLIs:
 * - Preserves real USERPROFILE (needed for Doubao & WorkBuddy auth)
 * - Ensures HOME is set (Doubao CLI fails with auth_unavailable when HOME is missing)
 * - Pins CODEX_HOME to empty sandbox directory to maintain anti-ban isolation
 */
export function buildChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const profile = env.USERPROFILE || os.homedir();
  env.USERPROFILE = profile;
  if (!env.HOME) {
    env.HOME = profile;
  }
  env.CODEX_HOME = SANDBOX_CODEX_HOME;
  return env;
}

/**
 * Kills a child process and its full process tree on Windows so aborted `work_chat`
 * runs cannot leave orphaned grandchild scripts modifying files.
 */
export function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
        stdio: "ignore",
        windowsHide: true,
      }).unref();
      return;
    } catch {
      /* fallback below */
    }
  }
  try {
    child.kill("SIGTERM");
  } catch {
    /* ignore */
  }
}
