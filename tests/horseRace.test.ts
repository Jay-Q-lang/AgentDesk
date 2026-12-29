import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../server/config.ts";
import { HubDb } from "../server/db.ts";
import { EventBus } from "../server/events.ts";
import { PowerGate } from "../server/powerGate.ts";
import { ChatEngine } from "../server/chatEngine.ts";
import {
  HorseRaceEngine,
  computeDeterministicVerdict,
  parseRaceVerdictJson,
} from "../server/horseRace.ts";
import { initGitRepo } from "../server/worktree.ts";
import type { CliAdapter } from "../server/adapters/types.ts";
import type { AgentId, HorseRaceRacer } from "../server/types.ts";

async function setupRaceEnv(
  adapters: Partial<Record<AgentId, CliAdapter>>,
  opts?: { powerOn?: AgentId[]; initGit?: boolean }
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-race-"));
  const workDir = path.join(dir, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, "README.md"), "# Race Repo\n", "utf8");

  if (opts?.initGit !== false) {
    await initGitRepo(workDir);
  }

  const cfgPath = path.join(dir, "config.json");
  const cfg = loadConfig(cfgPath);
  const gate = new PowerGate(cfgPath, cfg);
  for (const id of opts?.powerOn ?? ["doubao", "workbuddy"]) {
    gate.setPower(id, "on");
  }

  const db = new HubDb(path.join(dir, "hub.sqlite3"), workDir);
  const conv = db.createConversation({ title: "赛马测试", workDir });
  const bus = new EventBus();
  const chat = new ChatEngine({
    db,
    powerGate: gate,
    events: bus,
    uploadsRoot: path.join(dir, "uploads"),
    runsDir: path.join(dir, "runs"),
    adapterResolver: (id) => adapters[id] ?? null,
  });

  const storePath = path.join(dir, "races.json");
  const engine = new HorseRaceEngine({
    storePath,
    db,
    powerGate: gate,
    events: bus,
    chatEngine: chat,
  });

  return {
    dir,
    workDir,
    storePath,
    db,
    conv,
    gate,
    bus,
    chat,
    engine,
    cleanup: () => {
      bus.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("parseRaceVerdictJson extracts, validates allowedRacers, clamps scores, and trims pros/cons", () => {
  const raw = `评审完成：
\`\`\`race-verdict-json
{
  "winnerAgentId": "workbuddy",
  "summary": "WorkBuddy 实现更稳健且实测通过",
  "reason": "WorkBuddy 通过了全部单元测试，豆包存在边界空指针问题",
  "scores": {
    "doubao": { "score": -12, "pros": ["速度快"], "cons": ["实测失败", "缺边界校验", "c3", "c4", "c5"] },
    "workbuddy": { "score": 135, "pros": ["实测通过", "代码整洁"], "cons": [] },
    "claude": { "score": 99, "pros": ["非法选手应被忽略"], "cons": [] }
  }
}
\`\`\``;

  const parsed = parseRaceVerdictJson(raw, ["doubao", "workbuddy"]);
  assert.ok(parsed);
  assert.equal(parsed.winnerAgentId, "workbuddy");
  assert.equal(parsed.scores.doubao?.score, 0);
  assert.equal(parsed.scores.doubao?.cons.length, 4);
  assert.equal(parsed.scores.workbuddy?.score, 100);
  assert.equal((parsed.scores as Record<string, unknown>).claude, undefined);

  // Invalid winnerAgentId outside allowedRacers becomes null
  const invalidWinner = parseRaceVerdictJson(
    `{"winnerAgentId":"claude","summary":"s","reason":"r","scores":{"doubao":{"score":80,"pros":[],"cons":[]}}}`,
    ["doubao", "workbuddy"]
  );
  assert.ok(invalidWinner);
  assert.equal(invalidWinner.winnerAgentId, null);
});

test("computeDeterministicVerdict always crowns verify-passing racer over verify-failing racer", () => {
  const racers: HorseRaceRacer[] = [
    {
      agentId: "doubao",
      status: "done",
      durationMs: 1200,
      diffStats: { filesChanged: 2, additions: 40, deletions: 0, files: ["a.js", "b.js"] },
      verifyResult: {
        ok: false,
        exitCode: 1,
        command: "node -e 'process.exit(1)'",
        outputExcerpt: "AssertionError",
        durationMs: 80,
        timedOut: false,
      },
    },
    {
      agentId: "workbuddy",
      status: "done",
      durationMs: 3500,
      diffStats: { filesChanged: 1, additions: 15, deletions: 0, files: ["a.js"] },
      verifyResult: {
        ok: true,
        exitCode: 0,
        command: "node -e 'process.exit(0)'",
        outputExcerpt: "OK",
        durationMs: 90,
        timedOut: false,
      },
    },
  ];

  const verdict = computeDeterministicVerdict(racers);
  assert.equal(verdict.winnerAgentId, "workbuddy");
  assert.ok((verdict.scores.workbuddy?.score ?? 0) > (verdict.scores.doubao?.score ?? 0));
  assert.equal(verdict.scores.workbuddy?.score, 90); // 50 verify + 25 done + 15 diff
  assert.equal(verdict.scores.doubao?.score, 50); // 0 verify + 25 done + 15 diff + 10 faster
});

test("HorseRaceEngine runs dual workers concurrently in isolated worktrees, executes real verify gate, judges, and 1-click merges winner while cleaning loser", async () => {
  const timeline: string[] = [];
  const racerCwds: Record<string, string> = {};
  let judgePromptSeen = "";

  const env = await setupRaceEnv({
    gemini: {
      id: "gemini",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ prompt, onEvent }) => {
        judgePromptSeen = prompt;
        onEvent({
          type: "done",
          finalText: `\`\`\`race-verdict-json
{
  "winnerAgentId": "workbuddy",
  "summary": "WorkBuddy 实现正确且通过自动实测验证",
  "reason": "WorkBuddy 写出的 add(2, 3) === 5 实测通过，豆包版本返回错误值导致验证失败",
  "scores": {
    "doubao": { "score": 35, "pros": ["响应较快"], "cons": ["算术逻辑错误导致验证失败"] },
    "workbuddy": { "score": 96, "pros": ["实现准确", "实测验证一次通过"], "cons": [] }
  }
}
\`\`\``,
        });
      },
    },
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ cwd, onEvent }) => {
        timeline.push("start:doubao");
        racerCwds.doubao = cwd;
        await new Promise((r) => setTimeout(r, 40));
        // Buggy JS implementation (2 + 3 returns 999 -> fails verifyCommand)
        fs.writeFileSync(
          path.join(cwd, "calc.js"),
          "export function add(a, b) { return a + b + 994; }\n",
          "utf8"
        );
        onEvent({ type: "done", finalText: "豆包已完成 calc.js 实现" });
        timeline.push("end:doubao");
      },
    },
    workbuddy: {
      id: "workbuddy",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ cwd, onEvent }) => {
        timeline.push("start:workbuddy");
        racerCwds.workbuddy = cwd;
        await new Promise((r) => setTimeout(r, 40));
        // Correct JS implementation (2 + 3 === 5 -> passes verifyCommand)
        fs.writeFileSync(
          path.join(cwd, "calc.js"),
          "export function add(a, b) { return a + b; }\n",
          "utf8"
        );
        onEvent({ type: "done", finalText: "WorkBuddy 已完成 calc.js 并自检通过" });
        timeline.push("end:workbuddy");
      },
    },
  });
  env.gate.setBrowserBridgeEnabled(true);
  env.gate.setPower("gemini", "on");

  try {
    const verifyCommand =
      'node --input-type=module -e "import { add } from \'./calc.js\'; if (add(2, 3) !== 5) process.exit(1); console.log(\'PASS_ADD\');"';

    const race = await env.engine.startRace(env.conv.id, {
      goal: "实现 calc.js 导出 add(a, b)",
      verifyCommand,
    });

    // 1. Both racers ran concurrently in 2 distinct isolated worktrees!
    assert.equal(timeline.slice(0, 2).sort().join(","), "start:doubao,start:workbuddy");
    assert.ok(racerCwds.doubao && racerCwds.workbuddy);
    assert.notEqual(racerCwds.doubao, racerCwds.workbuddy);
    assert.notEqual(racerCwds.doubao, env.workDir);
    assert.notEqual(racerCwds.workbuddy, env.workDir);

    // 2. Real verifyCommand executed in both worktrees with opposite results
    const doubaoRacer = race.racers.find((r) => r.agentId === "doubao")!;
    const wbRacer = race.racers.find((r) => r.agentId === "workbuddy")!;
    assert.equal(doubaoRacer.status, "done");
    assert.equal(wbRacer.status, "done");
    assert.equal(doubaoRacer.verifyResult?.ok, false);
    assert.equal(wbRacer.verifyResult?.ok, true);
    assert.ok(wbRacer.verifyResult?.outputExcerpt.includes("PASS_ADD"));
    assert.equal(doubaoRacer.diffStats?.filesChanged, 1);
    assert.equal(wbRacer.diffStats?.filesChanged, 1);

    // 3. Judge received real diffs + real verify outputs and crowned workbuddy
    assert.ok(judgePromptSeen.includes("PASS_ADD"));
    assert.ok(judgePromptSeen.includes("calc.js"));
    assert.equal(race.phase, "concluded");
    assert.equal(race.verdict?.winnerAgentId, "workbuddy");
    assert.equal(wbRacer.score, 96);
    assert.equal(doubaoRacer.score, 35);
    assert.ok((wbRacer.pros?.length ?? 0) > 0);
    assert.ok((doubaoRacer.cons?.length ?? 0) > 0);

    // Main repo still clean before merge!
    assert.equal(fs.existsSync(path.join(env.workDir, "calc.js")), false);

    // 4. 1-Click Merge Winner: merges workbuddy into main & deletes doubao's losing worktree!
    const mergeRes = await env.engine.mergeWinner(race.id);
    assert.equal(mergeRes.ok, true);
    assert.equal(mergeRes.race.phase, "merged");
    assert.equal(mergeRes.race.mergedAgentId, "workbuddy");
    assert.ok(mergeRes.commitHash);

    // Winner's file is now on main workDir with exact winning code
    const mergedContent = fs.readFileSync(path.join(env.workDir, "calc.js"), "utf8");
    assert.ok(mergedContent.includes("return a + b;"));

    // Winner worktree marked merged; loser worktree folder deleted & marked discarded
    assert.equal(fs.existsSync(doubaoRacer.worktreePath!), false);
    assert.equal(fs.existsSync(wbRacer.worktreePath!), false);
    assert.equal(env.db.getWorktree(wbRacer.worktreeId!)?.status, "merged");
    assert.equal(env.db.getWorktree(doubaoRacer.worktreeId!)?.status, "discarded");

    // Persistence verified on disk
    assert.equal(fs.existsSync(env.storePath), true);
    assert.equal(env.engine.listRaces(env.conv.id).length, 1);
  } finally {
    env.cleanup();
  }
});

test("HorseRaceEngine enforces power-on guardrail, never self-judges when no foreign brain is ON, and discardAll cleans sandboxes", async () => {
  // Guardrail test: only 1 domestic agent powered ON -> must throw & keep workbuddy OFF
  const guardEnv = await setupRaceEnv({}, { powerOn: ["doubao"] });
  try {
    await assert.rejects(
      () => guardEnv.engine.startRace(guardEnv.conv.id, { goal: "测试断电防呆" }),
      /至少 2 位国内干将通电/
    );
    assert.equal(guardEnv.gate.getAgent("workbuddy").power, "off");
  } finally {
    guardEnv.cleanup();
  }

  // No-self-judge + discardAll test: when no foreign brain is ON, judgeAgentId is null (deterministic rubric, zero racer self-judging!)
  let doubaoJudgeCalls = 0;
  const discardEnv = await setupRaceEnv({
    doubao: {
      id: "doubao",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ cwd, capability, onEvent }) => {
        if (capability === "chat_only") {
          doubaoJudgeCalls += 1;
          onEvent({ type: "done", finalText: "should never self-judge" });
          return;
        }
        fs.writeFileSync(path.join(cwd, "draft-d.txt"), "doubao draft\n", "utf8");
        onEvent({ type: "done", finalText: "完成初稿" });
      },
    },
    workbuddy: {
      id: "workbuddy",
      listModels: async () => ({ models: [], fetchedAt: new Date().toISOString() }),
      run: async ({ cwd, onEvent }) => {
        fs.writeFileSync(path.join(cwd, "draft-w.txt"), "workbuddy draft\n", "utf8");
        onEvent({ type: "done", finalText: "完成初稿" });
      },
    },
  });

  try {
    // Locked/OFF judge -> falls back to deterministic objective rubric (judgeAgentId === null), never wakes claude and never self-judges!
    const race = await discardEnv.engine.startRace(discardEnv.conv.id, {
      goal: "写一个试验草稿",
      judgeAgentId: "claude",
    });
    assert.equal(discardEnv.gate.getAgent("claude").power, "off");
    assert.equal(doubaoJudgeCalls, 0, "Domestic racer must NEVER judge itself");
    assert.equal(race.judgeAgentId, null);
    assert.equal(race.verdict?.judgeAgentId, null);
    assert.equal(race.phase, "concluded");
    assert.ok(race.verdict?.winnerAgentId);

    const wtPaths = race.racers.map((r) => r.worktreePath!);
    const wtIds = race.racers.map((r) => r.worktreeId!);
    for (const p of wtPaths) {
      assert.equal(fs.existsSync(p), true);
    }

    const discarded = await discardEnv.engine.discardAll(race.id);
    assert.equal(discarded.phase, "discarded");

    for (const p of wtPaths) {
      assert.equal(fs.existsSync(p), false);
    }
    for (const id of wtIds) {
      assert.equal(discardEnv.db.getWorktree(id)?.status, "discarded");
    }
    // Main branch remains completely untouched
    assert.equal(fs.existsSync(path.join(discardEnv.workDir, "draft-d.txt")), false);
    assert.equal(fs.existsSync(path.join(discardEnv.workDir, "draft-w.txt")), false);
  } finally {
    discardEnv.cleanup();
  }
});
