import fs from "node:fs";
import path from "node:path";

export interface LocalSkill {
  name: string;
  description: string;
  path: string;
  source: string;
}

const FORBIDDEN_CREDENTIAL_DIR_RE = /(?:^|[\\/])\.(?:claude|codex|gemini)(?:[\\/]|$)/i;

function isForbiddenPath(p: string): boolean {
  if (FORBIDDEN_CREDENTIAL_DIR_RE.test(p)) return true;
  try {
    if (fs.existsSync(p)) {
      const real = fs.realpathSync(p);
      if (FORBIDDEN_CREDENTIAL_DIR_RE.test(real)) return true;
    }
  } catch {
    return true;
  }
  return false;
}

function parseFrontmatter(content: string): { name?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match) return {};
  const block = match[1];
  const nameMatch = /^name:\s*["']?(.+?)["']?\s*$/m.exec(block);
  const descMatch = /^description:\s*["']?(.+?)["']?\s*$/m.exec(block);
  return {
    name: nameMatch?.[1]?.trim(),
    description: descMatch?.[1]?.trim(),
  };
}

/**
 * Scans configured local skill directories read-only for `SKILL.md` frontmatter.
 * Hard-blocks any path inside `.claude`, `.codex`, or `.gemini` to enforce anti-ban isolation.
 */
export function scanLocalSkills(dirs: readonly string[]): LocalSkill[] {
  const seen = new Set<string>();
  const skills: LocalSkill[] = [];

  for (const rawDir of dirs) {
    if (!rawDir || isForbiddenPath(rawDir)) continue;
    const resolvedDir = path.resolve(rawDir);
    if (isForbiddenPath(resolvedDir) || !fs.existsSync(resolvedDir)) continue;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillDir = path.join(resolvedDir, entry.name);
      const skillFile = path.join(skillDir, "SKILL.md");
      if (isForbiddenPath(skillDir) || isForbiddenPath(skillFile)) continue;
      if (!fs.existsSync(skillFile)) continue;

      try {
        const raw = fs.readFileSync(skillFile, "utf8").slice(0, 4096);
        const fm = parseFrontmatter(raw);
        const name = fm.name || entry.name;
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        skills.push({
          name,
          description: fm.description || "本地技能",
          path: skillFile,
          source: path.basename(resolvedDir),
        });
      } catch {
        /* ignore unreadable skill */
      }
    }
  }

  return skills.sort((a, b) => a.name.localeCompare(b.name));
}
