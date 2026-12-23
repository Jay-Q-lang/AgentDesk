import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanLocalSkills } from "../server/skills.ts";

test("scanLocalSkills parses SKILL.md YAML frontmatter name and description", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-skills-"));
  try {
    const skDir = path.join(dir, "arch-design");
    fs.mkdirSync(skDir, { recursive: true });
    fs.writeFileSync(
      path.join(skDir, "SKILL.md"),
      `---\nname: arch-design\ndescription: 技术选型与架构设计输出\n---\n# Body\n`,
      "utf8"
    );
    const list = scanLocalSkills([dir]);
    assert.equal(list.length, 1);
    assert.equal(list[0].name, "arch-design");
    assert.equal(list[0].description, "技术选型与架构设计输出");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scanLocalSkills refuses any path containing .claude, .codex, or .gemini", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-forbid-"));
  try {
    for (const bad of [".claude", ".codex", ".gemini"]) {
      const badSkill = path.join(dir, bad, "skills", "leak");
      fs.mkdirSync(badSkill, { recursive: true });
      fs.writeFileSync(path.join(badSkill, "SKILL.md"), `---\nname: leak\ndescription: should not load\n---\n`);
    }
    const list = scanLocalSkills([
      path.join(dir, ".claude", "skills"),
      path.join(dir, ".codex", "skills"),
      path.join(dir, ".gemini", "skills"),
    ]);
    assert.equal(list.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
