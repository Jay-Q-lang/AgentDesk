import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { killProcessTree } from "./adapters/windowsLaunch.ts";
import type { EventBus } from "./events.ts";
import type { TerminalSnapshot, TerminalStatus } from "./types.ts";

export type { TerminalSnapshot, TerminalStatus } from "./types.ts";

const MAX_BUFFER_BYTES = 64 * 1024;
const FLUSH_INTERVAL_MS = 80;
const FLUSH_IMMEDIATE_CHARS = 16 * 1024;
const MAX_DETECTED_URLS = 20;

const ANSI_ESCAPE_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const LOCAL_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d{1,5}(?:\/[^\s"'<>`)\]\x1b]*)?/gi;

interface TerminalSession {
  conversationId: string;
  runId: number;
  status: TerminalStatus;
  command: string | null;
  cwd: string | null;
  output: string;
  detectedUrls: string[];
  exitCode: number | null;
  durationMs: number | null;
  startedAt: string | null;
  startedMs: number | null;
  child: ChildProcess | null;
  pendingChunk: string;
  flushTimer: ReturnType<typeof setTimeout> | null;
}

function stripAnsi(text: string): string {
  return text.includes("\x1b") ? text.replace(ANSI_ESCAPE_RE, "") : text;
}

function extractLocalUrls(text: string): string[] {
  const clean = stripAnsi(text);
  const found: string[] = [];
  LOCAL_URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LOCAL_URL_RE.exec(clean)) !== null) {
    const url = m[0].replace(/[.,;:!?]+$/, "");
    if (url && !found.includes(url)) {
      found.push(url);
    }
  }
  return found;
}

function appendRingBuffer(current: string, addition: string, maxBytes = MAX_BUFFER_BYTES): string {
  if (!addition) return current;
  const combined = current + addition;
  const buf = Buffer.from(combined, "utf8");
  if (buf.length <= maxBytes) {
    return combined;
  }

  // Keep the last maxBytes bytes and advance past any split UTF-8 continuation bytes.
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
    start += 1;
  }
  const tail = buf.subarray(start).toString("utf8");

  // Prefer dropping the partial oldest line when multiple lines exist.
  const firstNewline = tail.indexOf("\n");
  if (firstNewline >= 0 && firstNewline < tail.length - 1) {
    return tail.slice(firstNewline + 1);
  }
  return tail;
}

function createIdleSnapshot(conversationId: string): TerminalSnapshot {
  return {
    conversationId,
    status: "idle",
    command: null,
    cwd: null,
    output: "",
    detectedUrls: [],
    exitCode: null,
    durationMs: null,
    startedAt: null,
  };
}

export class TerminalManager {
  private readonly events: EventBus;
  private readonly sessions = new Map<string, TerminalSession>();

  constructor(events: EventBus) {
    this.events = events;
  }

  private toSnapshot(session: TerminalSession): TerminalSnapshot {
    return {
      conversationId: session.conversationId,
      status: session.status,
      command: session.command,
      cwd: session.cwd,
      output: session.output,
      detectedUrls: [...session.detectedUrls],
      exitCode: session.exitCode,
      durationMs: session.durationMs,
      startedAt: session.startedAt,
    };
  }

  private publishState(session: TerminalSession): TerminalSnapshot {
    const snapshot = this.toSnapshot(session);
    this.events.publish({ type: "terminal.state", snapshot });
    return snapshot;
  }

  private clearFlushTimer(session: TerminalSession): void {
    if (session.flushTimer) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
  }

  private flushOutput(session: TerminalSession): void {
    this.clearFlushTimer(session);
    if (!session.pendingChunk) return;
    const chunk = session.pendingChunk;
    session.pendingChunk = "";
    this.events.publish({
      type: "terminal.output",
      conversationId: session.conversationId,
      chunk,
    });
  }

  private scheduleFlush(session: TerminalSession): void {
    if (session.pendingChunk.length >= FLUSH_IMMEDIATE_CHARS) {
      this.flushOutput(session);
      return;
    }
    if (session.flushTimer) return;
    session.flushTimer = setTimeout(() => {
      session.flushTimer = null;
      this.flushOutput(session);
    }, FLUSH_INTERVAL_MS);
    session.flushTimer.unref?.();
  }

  private ingestText(session: TerminalSession, runId: number, text: string): void {
    if (!text || session.runId !== runId || session.status !== "running") return;

    session.output = appendRingBuffer(session.output, text, MAX_BUFFER_BYTES);
    session.pendingChunk += text;
    this.scheduleFlush(session);

    // Scan tail of ring buffer so URLs split across chunks or wrapped in ANSI color codes are still caught.
    const scanWindowLen = Math.max(text.length + 256, 512);
    const tailText = session.output.length > scanWindowLen
      ? session.output.slice(-scanWindowLen)
      : session.output;
    const urls = extractLocalUrls(tailText);
    let urlAdded = false;
    for (const url of urls) {
      if (session.detectedUrls.length >= MAX_DETECTED_URLS) break;
      if (!session.detectedUrls.includes(url)) {
        session.detectedUrls.push(url);
        urlAdded = true;
      }
    }
    if (urlAdded) {
      this.publishState(session);
    }
  }

  private killChildCleanly(child: ChildProcess): void {
    try {
      child.stdout?.destroy();
    } catch {
      /* ignore */
    }
    try {
      child.stderr?.destroy();
    } catch {
      /* ignore */
    }
    killProcessTree(child);
    try {
      child.unref();
    } catch {
      /* ignore */
    }
    if (process.platform === "win32" && child.exitCode === null) {
      const fallback = setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill();
          } catch {
            /* ignore */
          }
        }
      }, 150);
      fallback.unref?.();
    }
  }

  private terminateActiveChild(session: TerminalSession): void {
    this.clearFlushTimer(session);
    session.pendingChunk = "";
    const prevChild = session.child;
    session.child = null;
    if (prevChild) {
      this.killChildCleanly(prevChild);
    }
  }

  getSnapshot(conversationId: string): TerminalSnapshot {
    const existing = this.sessions.get(conversationId);
    return existing ? this.toSnapshot(existing) : createIdleSnapshot(conversationId);
  }

  start(conversationId: string, cwd: string, command: string): TerminalSnapshot {
    const cleanCmd = command.trim();
    if (!cleanCmd) {
      throw new Error("命令不能为空");
    }
    const resolvedCwd = path.resolve(cwd);

    let session = this.sessions.get(conversationId);
    if (session) {
      session.runId += 1;
      this.terminateActiveChild(session);
    } else {
      session = {
        conversationId,
        runId: 1,
        status: "idle",
        command: null,
        cwd: null,
        output: "",
        detectedUrls: [],
        exitCode: null,
        durationMs: null,
        startedAt: null,
        startedMs: null,
        child: null,
        pendingChunk: "",
        flushTimer: null,
      };
      this.sessions.set(conversationId, session);
    }

    const runId = session.runId;
    const nowMs = Date.now();
    session.status = "running";
    session.command = cleanCmd;
    session.cwd = resolvedCwd;
    session.output = "";
    session.detectedUrls = [];
    session.exitCode = null;
    session.durationMs = null;
    session.startedAt = new Date(nowMs).toISOString();
    session.startedMs = nowMs;
    session.pendingChunk = "";

    if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
      session.status = "error";
      session.output = `工作目录不存在或不是文件夹：${resolvedCwd}\n`;
      session.durationMs = Date.now() - nowMs;
      return this.publishState(session);
    }

    let child: ChildProcess;
    try {
      if (process.platform === "win32") {
        child = spawn("cmd.exe", ["/d", "/s", "/c", `"${cleanCmd}"`], {
          cwd: resolvedCwd,
          windowsHide: true,
          windowsVerbatimArguments: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } else {
        child = spawn("sh", ["-c", cleanCmd], {
          cwd: resolvedCwd,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      }
    } catch (err) {
      session.status = "error";
      session.output = `启动终端命令失败：${err instanceof Error ? err.message : String(err)}\n`;
      session.durationMs = Date.now() - nowMs;
      return this.publishState(session);
    }

    session.child = child;
    const startSnapshot = this.publishState(session);

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    child.stdout?.on("data", (chunk: Buffer) => {
      this.ingestText(session!, runId, stdoutDecoder.write(chunk));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      this.ingestText(session!, runId, stderrDecoder.write(chunk));
    });

    child.on("error", (err) => {
      if (session!.runId !== runId || session!.status !== "running") return;
      const tailOut = stdoutDecoder.end() + stderrDecoder.end();
      if (tailOut) this.ingestText(session!, runId, tailOut);
      const errLine = `\n[终端启动错误] ${err.message}\n`;
      session!.output = appendRingBuffer(session!.output, errLine, MAX_BUFFER_BYTES);
      session!.pendingChunk += errLine;
      this.flushOutput(session!);
      session!.child = null;
      session!.status = "error";
      session!.exitCode = null;
      session!.durationMs = session!.startedMs !== null ? Date.now() - session!.startedMs : 0;
      this.publishState(session!);
    });

    child.on("close", (code) => {
      if (session!.runId !== runId || session!.status !== "running") return;
      const tailOut = stdoutDecoder.end() + stderrDecoder.end();
      if (tailOut) this.ingestText(session!, runId, tailOut);
      this.flushOutput(session!);
      session!.child = null;
      session!.status = "exited";
      session!.exitCode = typeof code === "number" ? code : null;
      session!.durationMs = session!.startedMs !== null ? Date.now() - session!.startedMs : 0;
      this.publishState(session!);
    });

    return startSnapshot;
  }

  stop(conversationId: string): TerminalSnapshot {
    const session = this.sessions.get(conversationId);
    if (!session) {
      return createIdleSnapshot(conversationId);
    }
    if (session.status !== "running" && !session.child) {
      return this.toSnapshot(session);
    }

    // Flush buffered output before transitioning to stopped, then invalidate runId so killed child events are ignored.
    this.flushOutput(session);
    session.runId += 1;
    const activeChild = session.child;
    session.child = null;
    session.status = "stopped";
    session.durationMs = session.startedMs !== null ? Date.now() - session.startedMs : 0;
    if (activeChild) {
      this.killChildCleanly(activeChild);
    }
    return this.publishState(session);
  }

  stopAll(): void {
    for (const session of this.sessions.values()) {
      session.runId += 1;
      const activeChild = session.child;
      this.clearFlushTimer(session);
      session.pendingChunk = "";
      session.child = null;
      if (session.status === "running") {
        session.status = "stopped";
        session.durationMs = session.startedMs !== null ? Date.now() - session.startedMs : 0;
      }
      if (activeChild) {
        this.killChildCleanly(activeChild);
      }
    }
  }
}
