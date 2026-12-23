import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../server/config.ts";
import { AgentPowerOffError, PowerGate } from "../server/powerGate.ts";

function makeGate() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-gate-"));
  const cfgPath = path.join(dir, "config.json");
  const cfg = loadConfig(cfgPath);
  const gate = new PowerGate(cfgPath, cfg);
  return {
    gate,
    cfgPath,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test("assertCallable throws AgentPowerOffError when agent is off or locked", () => {
  const { gate, cleanup } = makeGate();
  try {
    assert.throws(() => gate.assertCallable("doubao"), AgentPowerOffError);
    assert.throws(() => gate.assertCallable("claude"), (err: unknown) => {
      return err instanceof AgentPowerOffError && err.code === "AGENT_LOCKED" && err.status === 403;
    });
  } finally {
    cleanup();
  }
});

test("setPower refuses to turn on locked foreign agents (claude, chatgpt, gemini)", () => {
  const { gate, cleanup } = makeGate();
  try {
    for (const id of ["claude", "chatgpt", "gemini"] as const) {
      assert.throws(() => gate.setPower(id, "on"), AgentPowerOffError);
      assert.equal(gate.getAgent(id).power, "off");
      assert.equal(gate.getAgent(id).locked, true);
    }
  } finally {
    cleanup();
  }
});

test("setPower toggles domestic agent on/off, triggers onAbort on off, and persists config", () => {
  const { gate, cfgPath, cleanup } = makeGate();
  try {
    let aborted = false;
    gate.setPower("doubao", "on");
    assert.doesNotThrow(() => gate.assertCallable("doubao"));
    assert.equal(loadConfig(cfgPath).agents.doubao.power, "on");

    gate.setPower("doubao", "off", () => {
      aborted = true;
    });
    assert.equal(aborted, true);
    assert.throws(() => gate.assertCallable("doubao"), AgentPowerOffError);
    assert.equal(loadConfig(cfgPath).agents.doubao.power, "off");
  } finally {
    cleanup();
  }
});

test("setCapability allows toggling domestic agent between work_chat and chat_only", () => {
  const { gate, cleanup } = makeGate();
  try {
    gate.setCapability("workbuddy", "chat_only");
    assert.equal(gate.getAgent("workbuddy").capability, "chat_only");
    gate.setCapability("workbuddy", "work_chat");
    assert.equal(gate.getAgent("workbuddy").capability, "work_chat");
    assert.throws(() => gate.setCapability("claude", "work_chat"), AgentPowerOffError);
  } finally {
    cleanup();
  }
});

test("fetchEgressIp parses response on demand and never runs automatically", async () => {
  const { gate, cleanup } = makeGate();
  try {
    const calledUrls: string[] = [];
    const info = await gate.fetchEgressIp(async (url) => {
      calledUrls.push(url);
      return {
        ok: true,
        json: async () => ({ ip: "120.23.45.67", country: "CN", region: "Guangdong", city: "Shenzhen", org: "China Telecom" }),
      };
    });
    assert.equal(calledUrls.length, 1);
    assert.equal(info.ip, "120.23.45.67");
    assert.equal(info.city, "Shenzhen");
    assert.ok(info.checkedAt);
  } finally {
    cleanup();
  }
});
