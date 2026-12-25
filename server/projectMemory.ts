import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MAX_PROJECT_MEMORY_BYTES = 48 * 1024;

export class ProjectMemoryStore {
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  private filePath(workDir: string): string {
    const norm = path.resolve(workDir.trim()).toLowerCase();
    const hash = crypto.createHash("sha1").update(norm).digest("hex").slice(0, 16);
    return path.join(this.rootDir, `${hash}.md`);
  }

  read(workDir: string): string {
    if (!workDir?.trim()) return "";
    const p = this.filePath(workDir);
    if (!fs.existsSync(p)) return "";
    try {
      return fs.readFileSync(p, "utf8");
    } catch {
      return "";
    }
  }

  write(workDir: string, content: string): string {
    if (!workDir?.trim()) return "";
    fs.mkdirSync(this.rootDir, { recursive: true });
    const trimmed = content.slice(-MAX_PROJECT_MEMORY_BYTES);
    fs.writeFileSync(this.filePath(workDir), trimmed, "utf8");
    return trimmed;
  }

  append(workDir: string, author: string, note: string): string {
    const clean = note.trim();
    if (!workDir?.trim() || !clean) return this.read(workDir);
    const existing = this.read(workDir);
    const header = existing ? "" : `# 项目共享记忆（${path.basename(workDir) || workDir}）\n`;
    const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
    const line = `\n- [${stamp}] (${author}) ${clean.replace(/\r?\n/g, " / ")}\n`;
    return this.write(workDir, header + existing + line);
  }
}
