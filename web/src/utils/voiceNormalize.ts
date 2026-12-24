// Post-processes Chinese/mixed speech-to-text output for AI 协作室 commander dictation.
// Converts spoken "@mention" phrases (e.g. "艾特豆包", "艾特杰米尼") into exact @tokens.

const MENTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:艾特|爱特|埃特|@|\bat\s*)[，,、\s]*(?:豆包|doubao)/gi, "@豆包 "],
  [/(?:艾特|爱特|埃特|@|\bat\s*)[，,、\s]*(?:工作搭子|沃克巴迪|work\s*buddy|code\s*buddy)/gi, "@WorkBuddy "],
  [/(?:艾特|爱特|埃特|@|\bat\s*)[，,、\s]*(?:杰米尼|吉米尼|双子座|gemini)/gi, "@Gemini "],
  [/(?:艾特|爱特|埃特|@|\bat\s*)[，,、\s]*(?:格罗克|格洛克|grok)/gi, "@Grok "],
  [/(?:艾特|爱特|埃特|@|\bat\s*)[，,、\s]*(?:克劳德|克劳迪|claude)/gi, "@Claude "],
  [/(?:艾特|爱特|埃特|@|\bat\s*)[，,、\s]*(?:chat\s*gpt|chatgpt|gpt)/gi, "@ChatGPT "],
  [/(?:艾特|爱特|埃特|@|\bat\s*)[，,、\s]*(?:全体在线|全体成员|全体|所有人|大家)/gi, "@全体在线 "],
];

const NAME_CLEANUP_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/杰米尼|吉米尼/g, "Gemini"],
  [/格罗克|格洛克/g, "Grok"],
  [/克劳德/g, "Claude"],
  [/\bchat\s+gpt\b/gi, "ChatGPT"],
  [/\bwork\s+buddy\b/gi, "WorkBuddy"],
];

export function normalizeVoiceText(raw: string): string {
  let out = raw;
  for (const [pattern, replacement] of MENTION_RULES) {
    out = out.replace(pattern, replacement);
  }
  for (const [pattern, replacement] of NAME_CLEANUP_RULES) {
    out = out.replace(pattern, replacement);
  }
  // Tidy duplicate spaces around normalized @tokens while keeping newlines intact
  out = out.replace(/[ \t]{2,}/g, " ");
  return out;
}

export function mergeVoiceDraft(baseText: string, committed: string, interim: string): string {
  const spoken = `${committed}${interim}`.trimStart();
  if (!spoken) return baseText;
  if (!baseText) return spoken;
  const needsGap = !/[\s\n]$/.test(baseText) && !/^[，。！？、,.!?\s]/.test(spoken);
  return `${baseText}${needsGap ? " " : ""}${spoken}`;
}
