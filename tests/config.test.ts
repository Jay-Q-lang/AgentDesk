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
} from "../server/config.ts";

test("normalizeBootConfig always locks foreign AIs and keeps domestic power state by default", () => {
  const cfg = defaultConfig();
  cfg.agents.doubao.power = "on";
  cfg.agents.workbuddy.power = "on";
  // Simulate tampered config attempting to unlock foreign agents
  cfg.agents.claude.locked = false;
  cfg.agents.claude.power = "on";
  cfg.agents.chatgpt.locked = false;
  cfg.agents.chatgpt.power = "on";
  cfg.agents.gemini.locked = false;
  cfg.agents.gemini.power = "on";

  const normalized = normalizeBootConfig(cfg);

  assert.equal(normalized.agents.doubao.power, "on");
  assert.equal(normalized.agents.workbuddy.power, "on");
  assert.equal(normalized.agents.claude.locked, true);
  assert.equal(normalized.agents.claude.power, "off");
  assert.equal(normalized.agents.chatgpt.locked, true);
  assert.equal(normalized.agents.chatgpt.power, "off");
  assert.equal(normalized.agents.gemini.locked, true);
  assert.equal(normalized.agents.gemini.power, "off");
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
