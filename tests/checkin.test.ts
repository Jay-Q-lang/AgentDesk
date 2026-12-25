import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claimWorkbuddyCheckin, getWorkbuddyCheckinStatus, runAllCheckins } from "../server/checkin.ts";

function makeTempAuthFile(dir: string) {
  const file = path.join(dir, "Tencent-Cloud.coding-copilot.info");
  fs.writeFileSync(
    file,
    JSON.stringify({
      account: { nickname: "Jay" },
      auth: {
        accessToken: "mock-access-token",
        refreshToken: "mock-refresh-token",
        domain: "www.codebuddy.cn",
        expiresAt: Date.now() + 3600_000,
      },
    }),
    "utf8"
  );
  return file;
}

test("WorkBuddy check-in queries status and claims once idempotently without desktop app", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-checkin-"));
  const authPath = makeTempAuthFile(dir);
  const calls: string[] = [];

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/v2/billing/meter/checkin-activity-status")) {
      return new Response(
        JSON.stringify({
          code: 0,
          msg: "OK",
          data: {
            active: true,
            today_checked_in: false,
            daily_credit: 100,
            today_credit: 100,
            total_credits: 6500,
            cumulative_days: 65,
            streak_days: 65,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.endsWith("/v2/billing/meter/daily-checkin")) {
      return new Response(
        JSON.stringify({
          code: 0,
          msg: "OK",
          data: {
            credit: 100,
            total_credits: 6600,
            streak_days: 66,
            cumulative_days: 66,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const status = await getWorkbuddyCheckinStatus({ authPaths: [authPath], fetchImpl: mockFetch });
    assert.equal(status.available, true);
    assert.equal(status.checkedInToday, false);
    assert.equal(status.streakDays, 65);
    assert.equal(status.totalCredits, 6500);

    const claim = await claimWorkbuddyCheckin({ authPaths: [authPath], fetchImpl: mockFetch });
    assert.equal(claim.ok, true);
    assert.equal(claim.claimedNow, true);
    assert.equal(claim.alreadyClaimed, false);
    assert.equal(claim.gainedCredits, 100);
    assert.equal(claim.streakDays, 66);
    assert.equal(claim.totalCredits, 6600);
    assert.ok(calls.some((u) => u.endsWith("/v2/billing/meter/daily-checkin")));

    // Already checked in -> idempotent skip (does NOT call daily-checkin again)
    const calls2: string[] = [];
    const alreadyFetch: typeof fetch = async (input) => {
      const url = String(input);
      calls2.push(url);
      return new Response(
        JSON.stringify({
          code: 0,
          msg: "OK",
          data: {
            active: true,
            today_checked_in: true,
            daily_credit: 100,
            today_credit: 100,
            total_credits: 6600,
            cumulative_days: 66,
            streak_days: 66,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };
    const claim2 = await claimWorkbuddyCheckin({ authPaths: [authPath], fetchImpl: alreadyFetch });
    assert.equal(claim2.ok, true);
    assert.equal(claim2.claimedNow, false);
    assert.equal(claim2.alreadyClaimed, true);
    assert.equal(calls2.some((u) => u.endsWith("/v2/billing/meter/daily-checkin")), false);

    // 3-in-1 orchestration aggregates WorkBuddy + Doubao + TRAE CN results cleanly
    const all = await runAllCheckins({
      workbuddyOpts: { authPaths: [authPath], fetchImpl: alreadyFetch },
      webCheckin: async (target) => ({
        ok: true,
        target,
        claimedNow: target === "doubao",
        alreadyClaimed: target === "trae",
        message: target === "doubao" ? "豆包签到成功 +200 额度" : "TRAE CN 今日已签到",
      }),
    });
    assert.equal(all.ok, true);
    assert.equal(all.items.workbuddy.alreadyClaimed, true);
    assert.equal(all.items.doubao.claimedNow, true);
    assert.equal(all.items.trae.alreadyClaimed, true);
    assert.match(all.message, /WorkBuddy/);
    assert.match(all.message, /豆包/);
    assert.match(all.message, /TRAE/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
