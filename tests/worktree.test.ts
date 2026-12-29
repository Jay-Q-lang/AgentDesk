import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { createHubServer } from "../server/index.ts";
import {
  createWorktree,
  discardWorktree,
  getWorktreeDiff,
  initGitRepo,
  inspectGitRepo,
  mergeWorktree,
} from "../server/worktree.ts";

test("Git worktree lifecycle isolates edits, computes red/green diff, merges cleanly, and discards without touching main", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-wt-test-"));
  const repoDir = path.join(dir, "project");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");

  try {
    // 1. Non-git dir detected cleanly, then initialized via initGitRepo
    const beforeInit = await inspectGitRepo(repoDir);
    assert.equal(beforeInit.isGitRepo, false);

    const afterInit = await initGitRepo(repoDir);
    assert.equal(afterInit.isGitRepo, true);
    assert.ok(afterInit.branch, "must have a current branch after init");

    // 2. Create two parallel worktrees (doubao + workbuddy) without touching main repo
    const wt1 = await createWorktree({
      repoDir,
      agentId: "doubao",
      title: "feat-hello",
      baseBranch: afterInit.branch!,
    });
    const wt2 = await createWorktree({
      repoDir,
      agentId: "workbuddy",
      title: "feat-discard",
      baseBranch: afterInit.branch!,
    });
    assert.equal(fs.existsSync(wt1.worktreePath), true);
    assert.equal(fs.existsSync(wt2.worktreePath), true);

    // Edit files inside each isolated worktree
    fs.writeFileSync(path.join(wt1.worktreePath, "app.ts"), "export const v = 2;\nexport const ok = true;\n", "utf8");
    fs.writeFileSync(path.join(wt1.worktreePath, "new-file.ts"), "export const added = 42;\n", "utf8");
    fs.writeFileSync(path.join(wt2.worktreePath, "app.ts"), "export const v = 999;\n", "utf8");

    // Main repo MUST remain untouched!
    assert.equal(fs.readFileSync(path.join(repoDir, "app.ts"), "utf8"), "export const v = 1;\n");

    // 3. Diff captures both modified and untracked files with accurate additions/deletions
    const diff1 = await getWorktreeDiff(wt1.worktreePath, wt1.baseBranch);
    assert.equal(diff1.clean, false);
    assert.ok(diff1.files.some((f) => f.path === "app.ts"));
    assert.ok(diff1.files.some((f) => f.path === "new-file.ts"));
    assert.ok(diff1.totalAdditions >= 3);
    assert.match(diff1.rawDiff, /\+export const v = 2;/);

    // 4. Discard wt2 -> removes directory & branch, keeps .hub-worktrees while wt1 is active, main untouched
    await discardWorktree({ repoDir, worktreePath: wt2.worktreePath, branch: wt2.branch });
    assert.equal(fs.existsSync(wt2.worktreePath), false);
    assert.equal(fs.existsSync(path.join(repoDir, ".hub-worktrees")), true);
    assert.equal(fs.readFileSync(path.join(repoDir, "app.ts"), "utf8"), "export const v = 1;\n");

    // 5. Merge wt1 -> brings changes into main repo and cleans up worktree + now-empty .hub-worktrees dir
    const merged = await mergeWorktree({
      repoDir,
      worktreePath: wt1.worktreePath,
      branch: wt1.branch,
      baseBranch: wt1.baseBranch,
      commitMessage: "feat: merge doubao sandbox",
    });
    assert.equal(merged.ok, true);
    assert.equal(fs.existsSync(wt1.worktreePath), false);
    assert.equal(fs.existsSync(path.join(repoDir, ".hub-worktrees")), false);
    assert.match(fs.readFileSync(path.join(repoDir, "app.ts"), "utf8"), /export const v = 2;/);
    assert.equal(fs.existsSync(path.join(repoDir, "new-file.ts")), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP Worktree API supports init-git, create sandbox, inspect diff, and merge cleanly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-wt-api-"));
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, "README.md"), "# Base\n", "utf8");

  const hub = createHubServer({
    dataDir: path.join(dir, "data"),
    defaultWorkDir: workDir,
    adapterResolver: () => null,
  });
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", () => resolve()));
  const port = (hub.server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const conv = hub.db.createConversation({ title: "Worktree API 测试", workDir });
    const initRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/worktrees/init-git`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(initRes.status, 200);
    const initData = (await initRes.json()) as { git: { isGitRepo: boolean } };
    assert.equal(initData.git.isGitRepo, true);

    const createRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/worktrees`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: "doubao", title: "api-test" }),
    });
    assert.equal(createRes.status, 201);
    const { worktree } = (await createRes.json()) as { worktree: { id: string; worktreePath: string; status: string } };
    assert.equal(worktree.status, "active");

    fs.writeFileSync(path.join(worktree.worktreePath, "hello.txt"), "from sandbox\n", "utf8");

    const diffRes = await fetch(`${baseUrl}/api/worktrees/${encodeURIComponent(worktree.id)}/diff`);
    assert.equal(diffRes.status, 200);
    const diffData = (await diffRes.json()) as { diff: { clean: boolean; files: Array<{ path: string }> } };
    assert.equal(diffData.diff.clean, false);
    assert.ok(diffData.diff.files.some((f) => f.path === "hello.txt"));

    const mergeRes = await fetch(`${baseUrl}/api/worktrees/${encodeURIComponent(worktree.id)}/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commitMessage: "feat: api merge" }),
    });
    assert.equal(mergeRes.status, 200);
    const mergeData = (await mergeRes.json()) as { ok: boolean; worktree: { status: string } };
    assert.equal(mergeData.ok, true);
    assert.equal(mergeData.worktree.status, "merged");
    assert.equal(fs.existsSync(path.join(workDir, ".hub-worktrees")), false);
    assert.equal(fs.readFileSync(path.join(workDir, "hello.txt"), "utf8").trim(), "from sandbox");
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
