import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventBus } from "../server/events.ts";
import { TerminalManager, type TerminalSnapshot } from "../server/terminal.ts";
import type { HubEvent } from "../server/types.ts";

function waitForTerminalState(
  events: EventBus,
  predicate: (snap: TerminalSnapshot) => boolean,
  timeoutMs = 10_000
): Promise<TerminalSnapshot> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error(`Timed out waiting for terminal.state after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    const off = events.onEvent((ev) => {
      if (ev.type === "terminal.state" && predicate(ev.snapshot)) {
        clearTimeout(timer);
        off();
        resolve(ev.snapshot);
      }
    });
  });
}

test("TerminalManager streams stdout/stderr, publishes terminal.output & terminal.state, and returns idle snapshot by default", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-term-basic-"));
  const events = new EventBus();
  const mgr = new TerminalManager(events);
  const received: HubEvent[] = [];
  const off = events.onEvent((ev) => received.push(ev));

  try {
    const idle = mgr.getSnapshot("conv-unknown");
    assert.equal(idle.status, "idle");
    assert.equal(idle.command, null);
    assert.equal(idle.output, "");
    assert.deepEqual(idle.detectedUrls, []);

    assert.throws(() => mgr.start("conv-1", dir, "   "), /命令不能为空/);

    const donePromise = waitForTerminalState(
      events,
      (s) => s.conversationId === "conv-1" && s.status === "exited"
    );
    const started = mgr.start(
      "conv-1",
      dir,
      `node -e "console.log('hello stdout'); console.error('hello stderr')"`
    );
    assert.equal(started.status, "running");
    assert.ok(started.startedAt);

    const finalSnap = await donePromise;
    assert.equal(finalSnap.status, "exited");
    assert.equal(finalSnap.exitCode, 0);
    assert.ok(typeof finalSnap.durationMs === "number" && finalSnap.durationMs >= 0);
    assert.match(finalSnap.output, /hello stdout/);
    assert.match(finalSnap.output, /hello stderr/);

    const outputEvents = received.filter(
      (e): e is Extract<HubEvent, { type: "terminal.output" }> =>
        e.type === "terminal.output" && e.conversationId === "conv-1"
    );
    assert.ok(outputEvents.length >= 1, "must emit at least one terminal.output event");
    const combinedChunks = outputEvents.map((e) => e.chunk).join("");
    assert.match(combinedChunks, /hello stdout/);
    assert.match(combinedChunks, /hello stderr/);

    // Non-zero exit code
    const failPromise = waitForTerminalState(
      events,
      (s) => s.conversationId === "conv-1" && s.status === "exited"
    );
    mgr.start("conv-1", dir, `node -e "console.error('boom'); process.exit(3)"`);
    const failSnap = await failPromise;
    assert.equal(failSnap.exitCode, 3);
    assert.match(failSnap.output, /boom/);
  } finally {
    off();
    mgr.stopAll();
    events.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TerminalManager detects localhost/127.0.0.1/[::1] URLs (including ANSI-styled Vite output) and deduplicates them", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-term-urls-"));
  const events = new EventBus();
  const mgr = new TerminalManager(events);
  const urlStates: TerminalSnapshot[] = [];
  const off = events.onEvent((ev) => {
    if (ev.type === "terminal.state" && ev.snapshot.conversationId === "conv-url") {
      urlStates.push(ev.snapshot);
    }
  });

  try {
    const script = [
      "console.log('Local: \\x1b[36mhttp://localhost:\\x1b[1m5173\\x1b[22m/\\x1b[39m');",
      "console.log('Again: http://localhost:5173/');",
      "console.log('API: https://127.0.0.1:8443/api/health.');",
      "console.log('IPv6: http://[::1]:4173/preview');",
    ].join(" ");
    const donePromise = waitForTerminalState(
      events,
      (s) => s.conversationId === "conv-url" && s.status === "exited"
    );
    mgr.start("conv-url", dir, `node -e "${script}"`);
    const snap = await donePromise;

    assert.deepEqual(snap.detectedUrls, [
      "http://localhost:5173/",
      "https://127.0.0.1:8443/api/health",
      "http://[::1]:4173/preview",
    ]);
    assert.ok(
      urlStates.some((s) => s.status === "running" && s.detectedUrls.length > 0),
      "must emit terminal.state while running when URLs are detected"
    );
  } finally {
    off();
    mgr.stopAll();
    events.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TerminalManager enforces 64KB ring buffer cap and keeps newest lines", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-term-ring-"));
  const events = new EventBus();
  const mgr = new TerminalManager(events);

  try {
    const donePromise = waitForTerminalState(
      events,
      (s) => s.conversationId === "conv-ring" && s.status === "exited",
      15_000
    );
    // Emit ~120 KB of numbered lines
    const cmd = `node -e "for (let i = 0; i < 1200; i++) console.log('LINE-' + String(i).padStart(4, '0') + '-' + 'X'.repeat(90)); console.log('FINAL_MARKER_OK');"`;
    mgr.start("conv-ring", dir, cmd);
    const snap = await donePromise;

    assert.equal(snap.exitCode, 0);
    const bytes = Buffer.byteLength(snap.output, "utf8");
    assert.ok(bytes <= 64 * 1024, `expected <= 65536 bytes, got ${bytes}`);
    assert.ok(bytes > 32 * 1024, `expected ring buffer to retain substantial tail, got ${bytes}`);
    assert.equal(snap.output.includes("LINE-0000-"), false, "earliest lines must be evicted");
    assert.ok(snap.output.includes("FINAL_MARKER_OK"), "newest marker must be retained");
  } finally {
    mgr.stopAll();
    events.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TerminalManager kills previous process tree on stop() and on restarting a new command", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-term-stop-"));
  const events = new EventBus();
  const mgr = new TerminalManager(events);

  try {
    // 1. Start a long-running command, wait for first output, then stop()
    const firstOut = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timeout waiting for tick")), 8000);
      t.unref?.();
      const off = events.onEvent((ev) => {
        if (ev.type === "terminal.output" && ev.conversationId === "conv-stop" && ev.chunk.includes("READY_TICK")) {
          clearTimeout(t);
          off();
          resolve();
        }
      });
    });
    mgr.start(
      "conv-stop",
      dir,
      `node -e "console.log('READY_TICK'); setTimeout(() => process.exit(0), 2500); setInterval(() => console.log('HEARTBEAT'), 300);"`
    );
    await firstOut;

    const stopped = mgr.stop("conv-stop");
    assert.equal(stopped.status, "stopped");
    assert.ok(typeof stopped.durationMs === "number" && stopped.durationMs >= 0);

    // Wait briefly to confirm killed process does not flip status back to exited
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(mgr.getSnapshot("conv-stop").status, "stopped");

    // 2. Start another long-running command, then immediately supersede with a short command
    mgr.start(
      "conv-stop",
      dir,
      `node -e "setTimeout(() => process.exit(0), 2500); setInterval(() => console.log('OLD_RUN'), 200);"`
    );
    const nextDone = waitForTerminalState(
      events,
      (s) => s.conversationId === "conv-stop" && s.status === "exited"
    );
    mgr.start("conv-stop", dir, `node -e "console.log('NEW_RUN_CLEAN')"`);
    const newSnap = await nextDone;
    assert.equal(newSnap.exitCode, 0);
    assert.match(newSnap.output, /NEW_RUN_CLEAN/);
    assert.equal(newSnap.output.includes("OLD_RUN"), false, "stale run output must not contaminate new run");

    // 3. Non-existent directory transitions cleanly to error without throwing
    const badSnap = mgr.start("conv-bad", path.join(dir, "missing-subdir"), "echo hi");
    assert.equal(badSnap.status, "error");
    assert.match(badSnap.output, /工作目录不存在/);
  } finally {
    mgr.stopAll();
    events.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* ignore transient Windows cwd lock if sandbox blocks taskkill on grandchild */
    }
  }
});
