import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertPathWithin,
  diffWorkDir,
  saveConversationUpload,
  snapshotWorkDir,
} from "../server/artifacts.ts";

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
