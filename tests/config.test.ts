import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadConfig,
  saveConfig,
  normalizeBootConfig,
  verifyPin,
  updatePin,
  defaultConfig,
  ALL_AGENT_IDS,
} from "../server/config.ts";

test("normalizeBootConfig always locks foreign AIs, removes trae/legacy keys, and migrates sendShortcut", () => {
  const cfg = defaultConfig() as unknown as Record<string, unknown>;
  const agents = cfg.agents as Record<string, Record<string, unknown>>;
  agents.doubao.power = "on";
  agents.workbuddy.power = "on";
  agents.trae = { id: "trae", name: "TRAE", power: "on", group: "worker", capability: "work_chat", locked: false };
  // Simulate tampered config attempting to unlock foreign agents
  for (const fid of ["claude", "chatgpt", "gemini", "grok"]) {
    agents[fid].locked = false;
    agents[fid].power = "on";
    agents[fid].capability = "work_chat";
  }
  // Legacy v1 keys that must be ignored cleanly
  cfg.polishEngine = "doubao";
  cfg.polishMode = "expand";
  cfg.orchestration = { defaultFacilitator: "doubao", sendShortcut: "ctrl_enter" };
  delete cfg.sendShortcut;

  const normalized = normalizeBootConfig(cfg);

  assert.equal(ALL_AGENT_IDS.length, 6);
  assert.equal("trae" in normalized.agents, false);
  assert.equal("polishEngine" in normalized, false);
  assert.equal("polishMode" in normalized, false);
  assert.equal("orchestration" in normalized, false);
  assert.equal(normalized.sendShortcut, "ctrl_enter");

  assert.equal(normalized.agents.doubao.power, "on");
  assert.equal(normalized.agents.workbuddy.power, "on");
  for (const fid of ["claude", "chatgpt", "gemini", "grok"] as const) {
    assert.equal(normalized.agents[fid].locked, true);
    assert.equal(normalized.agents[fid].power, "off");
    assert.equal(normalized.agents[fid].capability, "chat_only");
  }
});

test("normalizeBootConfig powers off domestic AIs when powerOffAllOnBoot is true", () => {
  const cfg = defaultConfig();
  cfg.powerOffAllOnBoot = true;
  cfg.agents.doubao.power = "on";
  cfg.agents.workbuddy.power = "on";

  const normalized = normalizeBootConfig(cfg);
  assert.equal(normalized.agents.doubao.power, "off");
  assert.equal(normalized.agents.workbuddy.power, "off");
});

test("loadConfig persists generated PIN and verifyPin validates correctly", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-cfg-"));
  const cfgPath = path.join(dir, "config.json");
  try {
    const cfg = loadConfig(cfgPath);
    assert.ok(fs.existsSync(cfgPath));
    assert.match(cfg.accessPin, /^\d{6}$/);
    assert.equal(verifyPin(cfg, cfg.accessPin), true);
    assert.equal(verifyPin(cfg, "000000" === cfg.accessPin ? "111111" : "000000"), false);

    const updated = updatePin(cfg, "246810");
    saveConfig(cfgPath, updated);
    const reloaded = loadConfig(cfgPath);
    assert.equal(verifyPin(reloaded, "246810"), true);
    assert.equal(verifyPin(reloaded, cfg.accessPin), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
