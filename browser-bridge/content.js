// Adapted from RenZekta/AI-Bridge (AGPL-3.0) with 2026 live DOM selectors from TED-H-com/multi-ai-chat (MIT).
// Supports ChatGPT, Claude, Gemini, and Grok real logged-in web tabs without bypassing any security/CAPTCHA checks.

const PROVIDER = detectProvider(location.hostname);
let runningRequest = null;
let cancelledRequestId = null;

const SITE_CONFIG = {
  chatgpt: {
    input: [
      "#prompt-textarea",
      ".ProseMirror[contenteditable='true']",
      "div[contenteditable='true'][data-placeholder]",
      "textarea",
    ],
    send: [
      "[data-testid='send-button']",
      "#composer-submit-button",
      "button[data-testid*='composer-send']",
      "button[data-composer-primary-action][type='submit']",
      "button[aria-label='Send prompt']",
      "button[aria-label='Send']",
      "button[aria-label*='发送']",
    ],
    stop: [
      "button[data-testid='stop-button']",
      "button[aria-label='Stop streaming']",
      "button[aria-label='Stop']",
      "button[aria-label='停止']",
      "button[aria-label*='停止']",
    ],
    output: ["[data-message-author-role='assistant'] .markdown", "[data-message-author-role='assistant']"],
  },
  claude: {
    input: [
      ".ProseMirror[contenteditable='true']",
      "[contenteditable='true'].ProseMirror",
      "fieldset div[contenteditable='true']",
      "[contenteditable='true'][role='textbox']",
    ],
    send: [
      "button[aria-label='Send Message']",
      "button[aria-label='Send message']",
      "button[aria-label='Send']",
      "button[data-testid='send-button']",
      "button[aria-label='发送消息']",
      "button[aria-label='傳送訊息']",
      "fieldset button[type='submit']",
    ],
    stop: [
      "button[aria-label='Stop Response']",
      "button[aria-label='Stop response']",
      "button[aria-label='Stop']",
      "button[aria-label='停止回复']",
      "button[aria-label='停止回答']",
      "button[aria-label='停止回應']",
      "button[aria-label='停止']",
    ],
    extractor: "claude",
    streamFinalOnly: true,
  },
  gemini: {
    input: [
      "rich-textarea .ql-editor[contenteditable='true']",
      "rich-textarea [contenteditable='true']",
      "div[contenteditable='true'][aria-label*='prompt' i]",
      "div[contenteditable='true'][aria-label*='task' i]",
      "textarea[placeholder*='Describe' i]",
      ".input-area [contenteditable='true']",
      "div[contenteditable='true']",
      "textarea",
    ],
    modelTrigger: [
      "button[data-test-id*='model' i]",
      "button[aria-label*='model' i]",
      "button[aria-haspopup='menu']",
      "button[aria-haspopup='listbox']",
    ],
    modelKeywordRe: /\b(helium|neon|flash|pro|thinking|ultra|gemini|everyday|deeper)\b/i,
    send: [
      "button.send-button:not(.stop)",
      "button[aria-label='Send message']",
      "button[aria-label='Send']",
      "button[aria-label='发送']",
      "button[aria-label='傳送訊息']",
      "button[data-mat-icon-name='send']",
      ".send-button-container button:not(.stop)",
    ],
    stop: [
      "button.send-button.stop",
      "button[data-test-id='stop-button']",
      "button[aria-label='Stop response']",
      "button[aria-label='Stop']",
      "button[aria-label='停止回复']",
      "button[aria-label='停止回應']",
      "button[aria-label='停止']",
    ],
    output: ["model-response .markdown", "model-response", "message-content", ".model-response"],
  },
  grok: {
    input: [
      "[data-testid='chat-input'] textarea[aria-label='Ask Grok anything']",
      "textarea[aria-label='Ask Grok anything']",
      "textarea[placeholder*='Ask' i]",
      "[data-testid='chat-input'] textarea",
      "[data-testid='chat-input'] .ProseMirror[contenteditable='true']",
      "[data-testid='chat-input'] [contenteditable='true']",
      ".ProseMirror[contenteditable='true']",
      "div[contenteditable='true']",
      "textarea",
    ],
    modelTrigger: [
      "button[data-testid*='model' i]",
      "button[aria-haspopup='menu']",
      "button[aria-haspopup='listbox']",
    ],
    modelKeywordRe: /\b(fast|build|auto|expert|heavy|grok|think|deeper)\b/i,
    send: [
      "button[data-testid='chat-submit']",
      "button[aria-label='Submit']",
      "button[aria-label='Send']",
      "button[type='submit']",
    ],
    stop: [
      "button[data-testid='chat-stop']",
      "button[data-testid='chat-stop-button']",
      "button[aria-label='Stop']",
      "button[aria-label='Stop generating']",
      "button[aria-label='Stop response']",
    ],
    extractor: "grok",
  },
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "bridge:list-models") {
    inspectWebModels(SITE_CONFIG[PROVIDER])
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ models: [] }));
    return true;
  }
  if (message?.type === "bridge:cancel") {
    if (runningRequest === message.id) {
      cancelledRequestId = message.id;
      clickStopButton(SITE_CONFIG[PROVIDER]);
    }
    sendResponse({ ok: true });
    return;
  }
  if (message?.type !== "bridge:run") return;
  if (runningRequest) {
    report({ type: "bridge:error", id: message.id, message: "该网页标签正在回复上一条消息，请稍候。" });
    sendResponse({ ok: false });
    return;
  }
  runRequest(message).catch((error) => report({ type: "bridge:error", id: message.id, message: error.message }));
  sendResponse({ ok: true });
});

report({ type: "bridge:status", status: "ready", provider: PROVIDER, url: location.href });

async function runRequest({ id, prompt, model }) {
  if (!PROVIDER) throw new Error("当前页面不是受支持的 AI 网页。");
  if (isChallengePage()) {
    throw new Error("该网页触发了人机验证（Cloudflare），请切到浏览器标签页手动通过后重试。");
  }
  runningRequest = id;
  cancelledRequestId = null;
  try {
    const config = SITE_CONFIG[PROVIDER];
    if (model && model !== "web-session") {
      await trySwitchWebModel(config, model);
    }
    const previousText = latestResponseText(config);
    const composer = findVisible(config.input);
    if (!composer) {
      throw new Error("未找到网页输入框，请确认该标签页已完成加载并已登录账号。");
    }
    if (isCovered(composer)) {
      throw new Error("网页输入框被弹窗或验证遮挡，请切到浏览器手动关闭弹窗后重试。");
    }
    setComposerText(composer, prompt);
    await delay(140);
    if (!clickSendButton(config)) {
      composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
      composer.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
    }
    await streamLatestResponse(id, config, previousText);
  } finally {
    runningRequest = null;
    if (cancelledRequestId === id) cancelledRequestId = null;
  }
}

function findModelTrigger(config) {
  if (!config) return null;
  const keywordRe =
    config.modelKeywordRe ??
    /\b(gpt|o1|o3|o4|astra|claude|sonnet|haiku|opus|helium|neon|flash|pro|fast|build|auto|expert|heavy|grok)\b/i;
  const specific = [
    ...(config.modelTrigger ?? []),
    "button[data-testid='model-switcher-dropdown-button']",
    "button[data-testid='model-selector-dropdown']",
  ];
  for (const sel of specific) {
    const matches = [...document.querySelectorAll(sel)].filter(isVisible);
    const hit = matches.find((b) => keywordRe.test(b.innerText || b.getAttribute("aria-label") || ""));
    if (hit) return hit;
  }
  const allBtns = [...document.querySelectorAll("button")].filter(isVisible);
  return (
    allBtns.find((b) => {
      const txt = (b.innerText || "").trim();
      return txt.length > 0 && txt.length <= 32 && keywordRe.test(txt) && !/upgrade|premium|免费试用|升级/i.test(txt);
    }) ?? null
  );
}

function readVisibleMenuItems() {
  const nodes = [
    ...document.querySelectorAll("[role='menuitem'], [role='menuitemradio'], [role='option'], [data-radix-collection-item]"),
  ].filter(isVisible);
  const out = [];
  const seen = new Set();
  for (const el of nodes) {
    const raw = (el.innerText || "").trim();
    if (!raw || raw.length > 80) continue;
    if (/premium|upgrade|免费试用|解锁扩展|subscribe|plus|pro plan/i.test(raw)) continue;
    const isLocked =
      el.getAttribute("aria-disabled") === "true" ||
      Boolean(el.querySelector("svg[class*='lock' i], [data-icon*='lock' i], [aria-label*='lock' i]"));
    const lines = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && !/^new$|^beta$/i.test(s));
    const primary = lines[0] || raw;
    const label = lines.length >= 2 ? `${lines[0]} (${lines[1]})` : primary;
    const id = lines.length >= 2 && lines[1].length <= 24 ? lines[1] : primary;
    if (seen.has(id.toLowerCase()) || isLocked) continue;
    seen.add(id.toLowerCase());
    out.push({ id, label, el });
  }
  return out;
}

async function inspectWebModels(config) {
  const trigger = findModelTrigger(config);
  if (!trigger) return { models: [] };
  const activeText = (trigger.innerText || "").trim().replace(/\s+/g, " ");
  trigger.click();
  await delay(220);
  const items = readVisibleMenuItems();
  // Close menu cleanly with Escape
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
  await delay(60);
  return {
    activeModel: activeText || undefined,
    models: items.map(({ id, label }) => ({ id, label, free: true })),
  };
}

async function trySwitchWebModel(config, targetModel) {
  const trigger = findModelTrigger(config);
  if (!trigger) return false;
  const curText = (trigger.innerText || "").trim().toLowerCase();
  const targetLower = targetModel.trim().toLowerCase();
  if (curText.includes(targetLower)) return true;

  trigger.click();
  await delay(240);
  const items = readVisibleMenuItems();
  const match = items.find(
    (it) =>
      it.id.toLowerCase() === targetLower ||
      it.label.toLowerCase().includes(targetLower) ||
      targetLower.includes(it.id.toLowerCase())
  );
  if (match) {
    match.el.click();
    await delay(180);
    return true;
  }
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
  await delay(60);
  return false;
}

function setComposerText(element, text) {
  element.focus({ preventScroll: true });
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
    const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value");
    descriptor?.set?.call(element, text);
  } else {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(element);
    range.deleteContents();
    range.collapse(true);
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.execCommand("insertText", false, text);
    if (element.textContent?.trim() !== text.trim()) element.textContent = text;
  }
  element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

function clickSendButton(config) {
  const selectors = [
    ...(config.send ?? []),
    "button[aria-label*='Send' i]",
    "button[aria-label*='Submit' i]",
    "button[aria-label*='发送']",
    "button[data-testid*='send' i]",
  ];
  for (const sel of selectors) {
    const candidates = document.querySelectorAll(sel);
    const btn = [...candidates].find((item) => isVisible(item) && !item.disabled && item.getAttribute("aria-disabled") !== "true");
    if (btn) {
      btn.click();
      return true;
    }
  }
  return false;
}

function clickStopButton(config) {
  if (!config?.stop) return;
  for (const sel of config.stop) {
    const btn = [...document.querySelectorAll(sel)].find(isVisible);
    if (btn) {
      btn.click();
      return;
    }
  }
}

async function streamLatestResponse(id, config, beforeText) {
  let lastText = beforeText;
  let sawResponse = false;
  let sawGenerating = false;
  let lastChangeAt = Date.now();
  const startedAt = Date.now();

  while (Date.now() - startedAt < 230_000) {
    if (cancelledRequestId === id) {
      report({ type: "bridge:error", id, message: "已取消生成" });
      return;
    }
    await delay(380);
    if (isChallengePage()) {
      throw new Error("生成过程中触发了人机验证，请切到浏览器标签页手动处理。");
    }
    const generating = isGenerating(config);
    sawGenerating ||= generating;
    const current = latestResponseText(config);
    if (current && current !== beforeText) {
      sawResponse = true;
      if (current.startsWith(lastText)) {
        const delta = current.slice(lastText.length);
        if (delta && !config.streamFinalOnly) report({ type: "bridge:chunk", id, text: delta });
      }
      if (current !== lastText) lastChangeAt = Date.now();
      lastText = current;
    }
    const quietFor = Date.now() - lastChangeAt;
    if (sawResponse && ((!generating && sawGenerating && quietFor > 900) || (!sawGenerating && quietFor > 3500))) {
      if (config.streamFinalOnly && lastText) report({ type: "bridge:chunk", id, text: lastText });
      report({ type: "bridge:complete", id, text: lastText });
      return;
    }
  }
  throw new Error("等待网页回复超时（可能遇到额度限制或网络抖动，请检查浏览器标签页）。");
}

function latestResponseText(config) {
  if (config.extractor === "claude") return latestClaudeResponseText();
  if (config.extractor === "grok") return latestGrokResponseText();
  for (const entry of config.output ?? []) {
    const selector = typeof entry === "string" ? entry : entry.selector;
    const matches = [...document.querySelectorAll(selector)].filter(isVisible).map(markdownFromElement).filter(Boolean);
    if (matches.length > 0) return matches.at(-1);
  }
  return "";
}

function latestGrokResponseText() {
  const candidates = [...document.querySelectorAll(".response-content-markdown, [data-testid='conversation-turn'] .markdown, .message-bubble:not(.user)")]
    .filter(isVisible)
    .filter((el) => !el.closest("[data-testid='user-message'], [data-message-author-role='user'], .message-bubble.user"));
  if (candidates.length > 0) {
    return markdownFromElement(candidates.at(-1));
  }
  return "";
}

function latestClaudeResponseText() {
  const selector = "[class*='font-claude-response']";
  const blocks = [...document.querySelectorAll(selector)].filter(isVisible);
  if (blocks.length > 0) {
    const latestBlock = blocks.at(-1);
    const root = latestBlock.closest("[data-test-render-count]") ?? latestBlock.parentElement;
    if (!root || root === latestBlock) return markdownFromElement(latestBlock);
    const groupedBlocks = [...root.querySelectorAll(selector)]
      .filter(isVisible)
      .filter((block, _index, all) => !all.some((other) => other !== block && other.contains(block)));
    const text = mergeClaudeResponseBlocks(groupedBlocks.map(markdownFromElement));
    if (text) return text;
  }
  const fallback = [...document.querySelectorAll("[data-test-render-count]")].filter(isVisible).at(-1);
  return fallback ? markdownFromElement(fallback) : "";
}

function mergeClaudeResponseBlocks(blocks) {
  const unique = [];
  for (const block of blocks) {
    if (!block || /^(?:musing|thinking|crystallizing|thought for\s+\d+s)/i.test(block.trim())) continue;
    if (unique.some((existing) => existing === block || existing.includes(block))) continue;
    while (unique.length > 0 && block.includes(unique.at(-1))) unique.pop();
    unique.push(block);
  }
  return unique.join("\n\n");
}

function markdownFromElement(element) {
  const markdown = renderMarkdownNode(element);
  return cleanMarkdown(markdown) || cleanText(element.innerText || "");
}

function renderMarkdownNode(node) {
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue.replace(/\s+/g, " ");
  if (node.nodeType !== Node.ELEMENT_NODE) return "";

  const tag = node.tagName.toLowerCase();
  const content = () => [...node.childNodes].map(renderMarkdownNode).join("");
  switch (tag) {
    case "br": return "\n";
    case "h1": case "h2": case "h3": case "h4": case "h5": case "h6":
      return `\n\n${"#".repeat(Number(tag[1]))} ${cleanMarkdown(content())}\n\n`;
    case "p": case "div": case "section": case "article":
      return `\n\n${content()}\n\n`;
    case "strong": case "b": return `**${cleanMarkdown(content())}**`;
    case "em": case "i": return `*${cleanMarkdown(content())}*`;
    case "del": case "s": return `~~${cleanMarkdown(content())}~~`;
    case "code": return `\`${node.textContent.replace(/`/g, "\\`")}\``;
    case "pre": {
      const code = node.querySelector("code");
      const src = (code ? code.textContent : node.textContent).replace(/^\n+|\n+$/g, "");
      const lang = code ? ([...code.classList].find((n) => n.startsWith("language-"))?.slice(9) ?? "") : "";
      return `\n\n\`\`\`${lang}\n${src}\n\`\`\`\n\n`;
    }
    case "a": {
      const label = cleanMarkdown(content());
      const href = node.getAttribute("href");
      return href && label ? `[${label}](${href})` : label;
    }
    case "blockquote":
      return `\n\n${cleanMarkdown(content()).split("\n").map((l) => `> ${l}`).join("\n")}\n\n`;
    case "ul":
    case "ol": {
      const ordered = tag === "ol";
      const items = [...node.children].filter((c) => c.tagName?.toLowerCase() === "li");
      return `\n\n${items.map((it, idx) => `${ordered ? `${idx + 1}.` : "-"} ${cleanMarkdown(renderMarkdownNode(it))}`).join("\n")}\n\n`;
    }
    case "hr": return "\n\n---\n\n";
    default: return content();
  }
}

function cleanMarkdown(value) {
  return value.replace(/\u00a0/g, " ").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function isGenerating(config) {
  const selectors = [
    ...(config?.stop ?? []),
    "button[aria-label*='Stop' i]",
    "button[aria-label*='停止']",
    "button[data-testid*='stop' i]",
  ];
  return selectors.some((sel) => [...document.querySelectorAll(sel)].some(isVisible));
}

const CHALLENGE_PAGE_MARKERS = "#challenge-form, .cf-turnstile, #cf-chl-widget, input[name='cf-turnstile-response']";

function isChallengePage() {
  return Boolean(document.querySelector(CHALLENGE_PAGE_MARKERS)) || /^just a moment\.\.\.$/i.test(document.title.trim());
}

function isCovered(element) {
  const rect = element.getBoundingClientRect();
  if (rect.width < 8 || rect.height < 8) return false;
  const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
  return hit !== null && !element.contains(hit) && !hit.contains(element);
}

function findVisible(selectors) {
  for (const selector of selectors) {
    const item = [...document.querySelectorAll(selector)].find(isVisible);
    if (item) return item;
  }
  return null;
}

function isVisible(element) {
  if (!(element instanceof HTMLElement)) return false;
  const style = getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden" && element.getClientRects().length > 0;
}

function cleanText(value) {
  return value.replace(/\u00a0/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

function report(message) {
  chrome.runtime.sendMessage({ type: "bridge:site-message", message }).catch(() => {});
}

function detectProvider(host) {
  if (host === "grok.com" || host.endsWith(".grok.com")) return "grok";
  if (host.endsWith("gemini.google.com")) return "gemini";
  if (host.endsWith("chatgpt.com")) return "chatgpt";
  if (host.endsWith("claude.ai")) return "claude";
  return null;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
