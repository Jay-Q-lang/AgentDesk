import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertPathWithin,
  diffWorkDir,
  guessMime,
  saveConversationUpload,
  snapshotWorkDir,
} from "../server/artifacts.ts";
import { createHubServer } from "../server/index.ts";

test("diffWorkDir detects created and modified files while ignoring .git and node_modules", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-art-"));
  try {
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(dir, "existing.md"), "v1");

    const before = snapshotWorkDir(dir);
    fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main");
    fs.writeFileSync(path.join(dir, "node_modules", "pkg", "index.js"), "ignored");
    fs.writeFileSync(path.join(dir, "created.ps1"), "Write-Host 'ok'");
    fs.writeFileSync(path.join(dir, "existing.md"), "v2-longer-content");
    const after = snapshotWorkDir(dir);

    const changed = diffWorkDir(before, after).map((c) => c.name).sort();
    assert.deepEqual(changed, ["created.ps1", "existing.md"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("assertPathWithin blocks .. traversal, unrelated paths, and cross-conversation upload leakage", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-guard-"));
  try {
    const workDir = path.join(dir, "work");
    const convA = path.join(dir, "uploads", "conv-a");
    const convB = path.join(dir, "uploads", "conv-b");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(convA, { recursive: true });
    fs.mkdirSync(convB, { recursive: true });
    const okFile = path.join(workDir, "note.md");
    const leakFile = path.join(convB, "secret.png");
    fs.writeFileSync(okFile, "hello");
    fs.writeFileSync(leakFile, "secret");

    assert.equal(assertPathWithin(okFile, [workDir, convA]), fs.realpathSync(okFile));
    assert.throws(() => assertPathWithin(path.join(workDir, "..", "uploads", "conv-b", "secret.png"), [workDir, convA]));
    assert.throws(() => assertPathWithin(leakFile, [workDir, convA]));
    assert.throws(() => assertPathWithin("C:\\Users\\Jay\\.codex\\auth.json", [workDir, convA]));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("saveConversationUpload isolates files under uploads/<convId>/ and sanitizes filenames", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-up-"));
  try {
    const saved = saveConversationUpload(dir, "conv-123", "../../evil name?.png", Buffer.from("PNGDATA"));
    assert.ok(saved.path.startsWith(path.join(dir, "conv-123")));
    assert.equal(saved.name.includes(".."), false);
    assert.equal(fs.readFileSync(saved.path, "utf8"), "PNGDATA");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("guessMime recognizes audio and video formats for inline browser playback", () => {
  assert.equal(guessMime("clip.mp3"), "audio/mpeg");
  assert.equal(guessMime("voice.wav"), "audio/wav");
  assert.equal(guessMime("memo.m4a"), "audio/mp4");
  assert.equal(guessMime("note.ogg"), "audio/ogg");
  assert.equal(guessMime("rec.webm"), "audio/webm");
  assert.equal(guessMime("demo.mp4"), "video/mp4");
});

test("GET /api/artifacts/:id/content supports HTTP Range 206 requests for audio/video scrubbing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-range-"));
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const prevNoOsNotify = process.env.HUB_DISABLE_OS_NOTIFY;
  process.env.HUB_DISABLE_OS_NOTIFY = "1";
  const hub = createHubServer({ dataDir: path.join(dir, "data"), defaultWorkDir: workDir, port: 0 });
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = hub.server.address() as { port: number };
  const base = `http://127.0.0.1:${port}`;
  try {
    const conv = hub.db.createConversation({ title: "音频Range测试", workDir });
    const payload = Buffer.from("0123456789ABCDEF");
    const upRes = await fetch(`${base}/api/conversations/${conv.id}/uploads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "voice.mp3", dataBase64: payload.toString("base64") }),
    });
    assert.equal(upRes.status, 201);
    const { artifact } = (await upRes.json()) as { artifact: { id: string; mime: string } };
    assert.equal(artifact.mime, "audio/mpeg");

    const rangeRes = await fetch(`${base}/api/artifacts/${artifact.id}/content`, {
      headers: { Range: "bytes=2-5" },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("accept-ranges"), "bytes");
    assert.equal(rangeRes.headers.get("content-range"), "bytes 2-5/16");
    assert.equal(await rangeRes.text(), "2345");
  } finally {
    if (prevNoOsNotify === undefined) delete process.env.HUB_DISABLE_OS_NOTIFY;
    else process.env.HUB_DISABLE_OS_NOTIFY = prevNoOsNotify;
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
