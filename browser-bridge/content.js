// Adapted from RenZekta/AI-Bridge (AGPL-3.0) with 2026 live DOM selectors from TED-H-com/multi-ai-chat (MIT).
// Supports ChatGPT, Claude, Gemini (classic + 2026 agent UI), and Grok real logged-in web tabs
// without bypassing any security/CAPTCHA checks.

(() => {
  const BRIDGE_VERSION = "1.1.2";
  if (window.__hubBridgeVersion === BRIDGE_VERSION) return;
  window.__hubBridgeVersion = BRIDGE_VERSION;

  const PROVIDER = detectProvider(location.hostname);
  let runningRequest = null;
  let cancelledRequestId = null;

  const NON_MODEL_BUTTON_RE =
    /upgrade|premium|免费试用|升级|share|分享|more|更多|options|选项|delete|删除|settings|设置|new chat|新对话|置顶|重命名|存档|copy|复制|登录|sign in|log in|get app|voice|语音|mic|麦克风|dictate|听写|speech|record|录音|attach|附件|upload|上传|跳过|skip|good response|bad response|show more|cancel|update|feedback|thumbs|like|dislike|regenerate|retry|重新生成|好的回复|错误响应|滚动至底部|添加文件/i;
  const NON_MODEL_MENU_ITEM_RE =
    /^(分享|置顶|重命名|添加到项目|标记为未读|复制对话|在新标签页中打开|存档|删除|delete|archive|pin|rename|share|copy|settings|设置|sign out|退出|log out|help|帮助|upgrade|premium|免费试用|解锁扩展|subscribe)/i;

  const SITE_CONFIG = {
    chatgpt: {
      input: [
        "#prompt-textarea",
        ".ProseMirror[contenteditable='true']",
        "div[contenteditable='true'][data-placeholder]",
        "textarea",
      ],
      modelTrigger: [
        "button[data-testid='model-switcher-dropdown-button']",
        "button[aria-label*='Model selector' i]",
      ],
      modelKeywordRe: /\b(chatgpt|gpt|o1|o3|o4|astra|mini|auto|instant|thinking)\b/i,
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
      modelTrigger: [
        "button[data-testid='model-selector-dropdown']",
        "button[aria-label*='model' i]",
      ],
      modelKeywordRe: /\b(claude|sonnet|haiku|opus)\b/i,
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
        "textarea[aria-label*='prompt' i]",
        "textarea[aria-label*='task' i]",
        ".input-area [contenteditable='true']",
        "[contenteditable='true'][role='textbox']",
        "div[contenteditable='true']",
        "textarea",
      ],
      modelTrigger: [
        "button[data-test-id='bard-mode-menu-button']",
        "button[aria-label*='mode picker' i]",
        "button[data-test-id*='model' i]",
        "button[aria-label*='model' i]",
        "button[aria-haspopup='menu']",
        "button[aria-haspopup='listbox']",
      ],
      modelKeywordRe: /\b(auto|helium|neon|flash|pro|thinking|ultra|gemini|fast|everyday|deeper|mode)\b/i,
      send: [
        "button.send-button:not(.stop)",
        "button.send-message-button",
        "button[aria-label='Send message']",
        "button[aria-label='Send']",
        "button[aria-label='Submit']",
        "button[aria-label='发送']",
        "button[aria-label='傳送訊息']",
        "button[aria-label='送出']",
        "button[data-mat-icon-name='send']",
        ".send-button-container button:not(.stop)",
        ".input-area-container button.send",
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
      thinking: [
        ".loading-indicator",
        ".thinking-indicator",
        "mat-progress-bar",
        ".response-streaming",
        "[data-test-id='response-loading']",
      ],
      output: [
        ".model-response-text .markdown",
        ".model-response-text",
        "model-response .markdown",
        "model-response message-content",
        "model-response",
        ".response-content .markdown",
        ".message-content[data-message-id]",
        "message-content",
        "[data-message-author-role='model']",
        "[data-test-id='model-response']",
        ".model-response",
      ],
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
        "div[contenteditable='true'][role='textbox']",
        "div[contenteditable='true']",
        "textarea",
      ],
      modelTrigger: [
        "button[aria-label^='型号']",
        "button[data-testid*='model' i]",
        "button[aria-label*='model' i]",
        "button[aria-haspopup='menu']",
        "button[aria-haspopup='listbox']",
      ],
      modelKeywordRe: /\b(fast|build|auto|expert|heavy|think|deeper)\b|型号/i,
      send: [
        "button[data-testid='chat-submit']",
        "button[aria-label='Submit']",
        "button[aria-label='Send']",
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
    if (message?.type === "bridge:inspect") {
      sendResponse(inspectPageDiagnostics(SITE_CONFIG[PROVIDER]));
      return;
    }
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

  report({ type: "bridge:status", status: "ready", provider: PROVIDER, url: location.href, version: BRIDGE_VERSION });

  function inspectPageDiagnostics(config) {
    const composer = config ? findVisible(config.input) : null;
    const trigger = config ? findModelTrigger(config, composer) : null;
    const sendBtn = config ? findSendButton(config, composer) : null;
    const responses = config ? collectResponses(config) : [];
    const visibleButtonsNearComposer = composer
      ? findButtonsNearComposer(composer)
          .slice(0, 10)
          .map((b) => ({
            text: (b.innerText || "").trim().slice(0, 40),
            aria: (b.getAttribute("aria-label") || "").slice(0, 40),
            testId: b.getAttribute("data-testid") || b.getAttribute("data-test-id") || "",
            disabled: Boolean(b.disabled || b.getAttribute("aria-disabled") === "true"),
            type: b.getAttribute("type") || "",
          }))
      : [];
    return {
      version: BRIDGE_VERSION,
      provider: PROVIDER,
      url: location.href,
      title: document.title,
      visibilityState: document.visibilityState,
      isChallenge: isChallengePage(),
      runningRequest,
      hasShadowRoots: hasAnyShadowRoot(),
      composer: composer
        ? {
            tag: composer.tagName,
            role: composer.getAttribute("role") || "",
            aria: composer.getAttribute("aria-label") || "",
            placeholder: composer.getAttribute("placeholder") || composer.getAttribute("data-placeholder") || "",
            contentEditable: composer.isContentEditable,
            covered: isCovered(composer),
            textLen: readComposerText(composer).length,
          }
        : null,
      modelTrigger: trigger
        ? {
            text: (trigger.innerText || "").trim().slice(0, 40),
            aria: (trigger.getAttribute("aria-label") || "").slice(0, 40),
            haspopup: trigger.getAttribute("aria-haspopup") || "",
          }
        : null,
      sendButton: sendBtn
        ? {
            text: (sendBtn.innerText || "").trim().slice(0, 30),
            aria: (sendBtn.getAttribute("aria-label") || "").slice(0, 40),
            disabled: Boolean(sendBtn.disabled || sendBtn.getAttribute("aria-disabled") === "true"),
          }
        : null,
      buttonsNearComposer: visibleButtonsNearComposer,
      responseCount: responses.length,
      latestResponsePreview: (responses.at(-1) || "").slice(0, 120),
      isGenerating: config ? isGenerating(config) : false,
    };
  }

  async function runRequest({ id, prompt, model }) {
    if (!PROVIDER) throw new Error("当前页面不是受支持的 AI 网页。");
    if (isChallengePage()) {
      throw new Error("该网页触发了人机验证（Cloudflare），请切到浏览器标签页手动通过后重试。");
    }
    runningRequest = id;
    cancelledRequestId = null;
    try {
      const config = SITE_CONFIG[PROVIDER];
      let composer = findVisible(config.input);
      if (!composer) {
        throw new Error("未找到网页输入框，请确认该标签页已完成加载并已登录账号。");
      }
      if (model && model !== "web-session") {
        await trySwitchWebModel(config, model, composer);
        composer = findVisible(config.input) ?? composer;
      }
      if (isCovered(composer)) {
        throw new Error("网页输入框被弹窗或验证遮挡，请切到浏览器手动关闭弹窗后重试。");
      }

      const beforeResponses = collectResponses(config);
      const beforeText = beforeResponses.at(-1) || "";
      const beforeCount = beforeResponses.length;

      const injected = await injectComposerText(composer, prompt);
      if (!injected) {
        throw new Error("无法向网页输入框写入内容（可能是后台标签页受限），请切到该网页标签页看一眼后重试。");
      }

      const submitWay = await submitComposer(config, composer);
      await streamLatestResponse(id, config, composer, {
        beforeText,
        beforeCount,
        promptSnippet: prompt.trim().slice(0, 40),
        submitWay,
      });
    } finally {
      runningRequest = null;
      if (cancelledRequestId === id) cancelledRequestId = null;
    }
  }

  function queryAllDeep(selector, root = document) {
    const results = [];
    const seen = new Set();
    const visit = (node) => {
      if (!node || typeof node.querySelectorAll !== "function") return;
      try {
        for (const el of node.querySelectorAll(selector)) {
          if (!seen.has(el)) {
            seen.add(el);
            results.push(el);
          }
        }
      } catch {
        // Ignore invalid selector in older engines
      }
      const all = node.querySelectorAll("*");
      for (const el of all) {
        if (el.shadowRoot) visit(el.shadowRoot);
      }
    };
    visit(root);
    return results;
  }

  function hasAnyShadowRoot() {
    for (const el of document.querySelectorAll("*")) {
      if (el.shadowRoot) return true;
    }
    return false;
  }

  function isInSidebarOrNav(el) {
    if (!el || typeof el.closest !== "function") return false;
    if (el.closest("nav, aside, [role='navigation'], [data-testid*='sidebar' i], [class*='sidebar' i]")) return true;
    const rect = el.getBoundingClientRect();
    // Narrow left sidebar column heuristic when viewport is wide
    if (window.innerWidth >= 900 && rect.right < 290 && rect.top > 70) return true;
    return false;
  }

  function findComposerContainer(composer) {
    if (!composer) return null;
    return (
      composer.closest("form, [data-testid='chat-input'], .input-area-container, .input-area, fieldset, [class*='composer' i], [class*='prompt' i], [class*='input-box' i]") ||
      composer.parentElement?.parentElement ||
      composer.parentElement
    );
  }

  function findButtonsNearComposer(composer) {
    if (!composer) return [];
    const compRect = composer.getBoundingClientRect();
    const container = findComposerContainer(composer);
    const inContainer = container ? queryAllDeep("button", container).filter(isVisible) : [];
    const nearByRect = queryAllDeep("button")
      .filter(isVisible)
      .filter((b) => {
        if (isInSidebarOrNav(b)) return false;
        const r = b.getBoundingClientRect();
        return Math.abs(r.top - compRect.top) < 160 && Math.abs(r.left - compRect.left) < Math.max(compRect.width + 260, 700);
      });
    const merged = [...inContainer];
    for (const b of nearByRect) {
      if (!merged.includes(b)) merged.push(b);
    }
    return merged;
  }

  function findModelTrigger(config, composerOverride = null) {
    if (!config) return null;
    const composer = composerOverride ?? findVisible(config.input);
    const keywordRe =
      config.modelKeywordRe ??
      /\b(gpt|o1|o3|o4|astra|claude|sonnet|haiku|opus|helium|neon|flash|pro|fast|build|auto|expert|heavy)\b/i;

    const scoreCandidate = (btn, nearComposer) => {
      if (!isVisible(btn) || isInSidebarOrNav(btn)) return -1;
      const txt = (btn.innerText || "").trim().replace(/\s+/g, " ");
      const aria = (btn.getAttribute("aria-label") || "").trim();
      const combined = `${txt} ${aria}`.trim();
      if (!combined || txt.length > 36) return -1;
      if (NON_MODEL_BUTTON_RE.test(combined)) return -1;
      if (!keywordRe.test(combined)) return -1;
      let score = 10;
      if (nearComposer) score += 30;
      if (btn.getAttribute("aria-haspopup")) score += 15;
      if (/model/i.test(btn.getAttribute("data-testid") || btn.getAttribute("data-test-id") || aria)) score += 25;
      if (btn.closest("header")) score += 10;
      return score;
    };

    const candidates = [];
    const nearBtns = composer ? findButtonsNearComposer(composer) : [];
    const nearSet = new Set(nearBtns);
    for (const btn of nearBtns) {
      const s = scoreCandidate(btn, true);
      if (s > 0) candidates.push({ btn, score: s });
    }
    for (const sel of [
      ...(config.modelTrigger ?? []),
      "button[data-testid='model-switcher-dropdown-button']",
      "button[data-testid='model-selector-dropdown']",
      "header button",
    ]) {
      for (const btn of queryAllDeep(sel)) {
        if (nearSet.has(btn)) continue;
        const s = scoreCandidate(btn, false);
        if (s > 0) candidates.push({ btn, score: s });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0]?.btn ?? null;
  }

  function readVisibleMenuItems() {
    const selectors = [
      "[role='menuitem']",
      "[role='menuitemradio']",
      "[role='option']",
      "[data-radix-collection-item]",
      ".cdk-overlay-container button",
      ".cdk-overlay-container [role='menuitem']",
      "[role='menu'] button",
      "[role='listbox'] button",
      "button.mat-mdc-menu-item",
    ];
    const nodes = queryAllDeep(selectors.join(", ")).filter(isVisible);
    const out = [];
    const seen = new Set();
    for (const el of nodes) {
      if (isInSidebarOrNav(el)) continue;
      const raw = (el.innerText || "").trim();
      if (!raw || raw.length > 90) continue;
      if (NON_MODEL_MENU_ITEM_RE.test(raw)) continue;
      if (/premium for|upgrade|免费试用|解锁扩展|subscribe/i.test(raw)) continue;
      const isLocked =
        el.disabled ||
        el.getAttribute("aria-disabled") === "true" ||
        Boolean(el.querySelector("svg[class*='lock' i], [data-icon*='lock' i], [aria-label*='lock' i], mat-icon[data-mat-icon-name='lock']"));
      const lines = raw
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !/^new$|^beta$|^✓$|^✔$/i.test(s));
      if (lines.length === 0) continue;
      const primary = lines[0];
      if (NON_MODEL_MENU_ITEM_RE.test(primary)) continue;
      const label = lines.length >= 2 ? `${lines[0]} (${lines[1]})` : primary;
      const id = lines.length >= 2 && lines[1].length <= 24 ? lines[1] : primary;
      if (seen.has(id.toLowerCase()) || isLocked) continue;
      seen.add(id.toLowerCase());
      out.push({ id, label, el });
    }
    return out;
  }

  async function inspectWebModels(config) {
    const composer = findVisible(config?.input ?? []);
    const trigger = findModelTrigger(config, composer);
    if (!trigger) return { models: [] };
    const activeText = (trigger.innerText || "").trim().replace(/\s+/g, " ");
    trigger.click();
    await delay(260);
    const items = readVisibleMenuItems();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
    await delay(60);
    return {
      activeModel: activeText || undefined,
      models: items.map(({ id, label }) => ({ id, label, free: true })),
    };
  }

  async function trySwitchWebModel(config, targetModel, composer) {
    const trigger = findModelTrigger(config, composer);
    if (!trigger) return false;
    const curText = (trigger.innerText || "").trim().toLowerCase();
    const targetLower = targetModel.trim().toLowerCase();
    if (curText.includes(targetLower)) return true;

    trigger.click();
    await delay(260);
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

  function readComposerText(element) {
    if (!element) return "";
    if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
      return element.value || "";
    }
    return (element.innerText || element.textContent || "").replace(/\u200b/g, "");
  }

  async function injectComposerText(element, text) {
    element.focus({ preventScroll: true });
    if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
      const proto =
        element instanceof HTMLTextAreaElement
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
      if (descriptor?.set) descriptor.set.call(element, text);
      else element.value = text;
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return readComposerText(element).trim().length > 0;
    }

    // Strategy 1: native execCommand("insertText")
    try {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(element);
      selection?.removeAllRanges();
      selection?.addRange(range);
      document.execCommand("insertText", false, text);
    } catch {
      // fall through
    }
    if (readComposerText(element).trim().length > 0) {
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      return true;
    }

    // Strategy 2: synthetic ClipboardEvent("paste") — works in background tabs for Quill/ProseMirror/Lexical
    try {
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      const pasteEvent = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      element.dispatchEvent(pasteEvent);
    } catch {
      // fall through
    }
    await delay(60);
    if (readComposerText(element).trim().length > 0) {
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: text }));
      return true;
    }

    // Strategy 3: paragraph/textContent fallback + beforeinput/input events
    element.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: text }));
    if (element.classList.contains("ql-editor") || element.classList.contains("ProseMirror")) {
      element.innerHTML = "";
      for (const line of text.split("\n")) {
        const p = document.createElement("p");
        if (line) p.textContent = line;
        else p.appendChild(document.createElement("br"));
        element.appendChild(p);
      }
    } else {
      element.textContent = text;
    }
    element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return readComposerText(element).trim().length > 0;
  }

  function isButtonEnabled(btn) {
    return (
      isVisible(btn) &&
      !btn.disabled &&
      btn.getAttribute("aria-disabled") !== "true" &&
      btn.getAttribute("data-disabled") !== "true"
    );
  }

  function findSendButton(config, composer, allowHeuristic = false) {
    const container = findComposerContainer(composer);
    const selectors = [
      ...(config.send ?? []),
      "button[aria-label*='Send' i]",
      "button[aria-label*='Submit' i]",
      "button[aria-label*='发送消息']",
      "button[data-testid*='send' i]",
      "button[data-testid*='submit' i]",
    ];
    // Pass 1: search explicit send selectors INSIDE composer container first (avoids onboarding/message-action cards)
    if (container) {
      for (const sel of selectors) {
        const btn = queryAllDeep(sel, container).find((item) => isButtonEnabled(item) && !isInSidebarOrNav(item));
        if (btn) return btn;
      }
      const containerSubmit = queryAllDeep("button[type='submit'], button[aria-label='发送']", container).find(
        (item) => isButtonEnabled(item) && !isInSidebarOrNav(item)
      );
      if (containerSubmit) return containerSubmit;
    }
    // Pass 2: explicit global selectors (excluding generic submit/发送 outside composer)
    for (const sel of selectors) {
      const btn = queryAllDeep(sel).find((item) => isButtonEnabled(item) && !isInSidebarOrNav(item));
      if (btn) return btn;
    }
    if (!allowHeuristic || !composer || !container) return null;

    // Pass 3: heuristic fallback — strictly INSIDE composer container, rightmost enabled icon button (e.g. ↑)
    const compRect = composer.getBoundingClientRect();
    const nearBtns = queryAllDeep("button", container).filter((btn) => {
      if (!isButtonEnabled(btn) || isInSidebarOrNav(btn)) return false;
      const txt = (btn.innerText || "").trim();
      const aria = (btn.getAttribute("aria-label") || "").trim();
      const combined = `${txt} ${aria}`;
      if (NON_MODEL_BUTTON_RE.test(combined)) return false;
      if (config.modelKeywordRe?.test(combined)) return false;
      if (btn.getAttribute("aria-haspopup")) return false;
      if (txt.length > 8) return false;
      const r = btn.getBoundingClientRect();
      return (
        Math.abs(r.top - compRect.top) < 85 &&
        r.left >= compRect.left + compRect.width * 0.45 &&
        (btn.querySelector("svg, mat-icon") || btn.type === "submit")
      );
    });
    if (nearBtns.length > 0) {
      nearBtns.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
      return nearBtns[0];
    }
    return null;
  }

  function pressEnter(composer) {
    composer.focus({ preventScroll: true });
    for (const type of ["keydown", "keypress", "keyup"]) {
      composer.dispatchEvent(
        new KeyboardEvent(type, {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        })
      );
    }
  }

  async function submitComposer(config, composer) {
    // Let Quill/React/Angular flush one micro-cycle via unthrottled SW timer so the real Send button swaps in
    await delay(120);
    for (let attempt = 0; attempt < 10; attempt++) {
      const btn = findSendButton(config, composer, attempt >= 5);
      if (btn) {
        btn.click();
        await delay(280);
        // Verify composer cleared or generation started; if still populated, retry click or Enter!
        const liveComposer = findVisible(config.input) ?? composer;
        const stillHasText = liveComposer && liveComposer.isConnected && readComposerText(liveComposer).trim().length > 0;
        if (!stillHasText || isGenerating(config)) {
          return "button";
        }
        // Retry once more with Enter if button click didn't take on first frame
        if (attempt >= 2) {
          pressEnter(liveComposer);
          await delay(220);
          if (readComposerText(liveComposer).trim().length === 0 || isGenerating(config)) {
            return "button+enter";
          }
        }
      } else {
        await delay(140);
      }
    }
    // Fallback: Enter key sequence + form.requestSubmit
    pressEnter(composer);
    const form = composer.closest("form");
    if (form && typeof form.requestSubmit === "function") {
      try {
        form.requestSubmit();
      } catch {
        // ignore
      }
    }
    return "enter";
  }

  function clickStopButton(config) {
    if (!config?.stop) return;
    for (const sel of config.stop) {
      const btn = queryAllDeep(sel).find(isVisible);
      if (btn) {
        btn.click();
        return;
      }
    }
  }

  async function streamLatestResponse(id, config, composer, baseline) {
    let lastText = baseline.beforeText;
    let sawResponse = false;
    let sawGenerating = false;
    let sawSubmit = false;
    let lastChangeAt = Date.now();
    const startedAt = Date.now();

    return new Promise((resolve, reject) => {
      let finished = false;
      let observer = null;

      const cleanup = () => {
        finished = true;
        if (observer) observer.disconnect();
      };

      const fail = (message) => {
        if (finished) return;
        cleanup();
        reject(new Error(message));
      };

      const succeed = (text) => {
        if (finished) return;
        cleanup();
        if (config.streamFinalOnly && text) report({ type: "bridge:chunk", id, text });
        report({ type: "bridge:complete", id, text });
        resolve();
      };

      const check = () => {
        if (finished) return;
        if (cancelledRequestId === id) {
          cleanup();
          report({ type: "bridge:error", id, message: "已取消生成" });
          resolve();
          return;
        }
        if (isChallengePage()) {
          fail("生成过程中触发了人机验证，请切到浏览器标签页手动处理。");
          return;
        }

        const now = Date.now();
        const elapsed = now - startedAt;
        const responses = collectResponses(config);
        const rawCurrent = responses.at(-1) || "";
        const isThinkingPlaceholder = isPlaceholderThinkingText(rawCurrent);
        const current = isThinkingPlaceholder ? "" : cleanProviderReply(PROVIDER, rawCurrent);
        const generating = isGenerating(config) || isThinkingPlaceholder;
        if (generating) {
          sawGenerating = true;
          sawSubmit = true;
        }

        const currentComposer = findVisible(config.input) ?? composer;
        const composerCleared = !currentComposer || !currentComposer.isConnected || readComposerText(currentComposer).trim().length === 0;
        if (composerCleared) sawSubmit = true;

        const cleanBefore = cleanProviderReply(PROVIDER, baseline.beforeText);
        const hasNewResponse =
          Boolean(current) && (responses.length > baseline.beforeCount || current !== cleanBefore);

        if (hasNewResponse) {
          sawSubmit = true;
          sawResponse = true;
          if (current.startsWith(lastText) && lastText !== cleanBefore) {
            const delta = current.slice(lastText.length);
            if (delta && !config.streamFinalOnly) report({ type: "bridge:chunk", id, text: delta });
          } else if (lastText === cleanBefore || lastText === baseline.beforeText) {
            if (!config.streamFinalOnly) report({ type: "bridge:chunk", id, text: current });
          } else if (current !== lastText && !config.streamFinalOnly) {
            if (current.length > lastText.length && current.startsWith(lastText.slice(0, Math.min(40, lastText.length)))) {
              const delta = current.slice(lastText.length);
              if (delta) report({ type: "bridge:chunk", id, text: delta });
            }
          }
          if (current !== lastText) lastChangeAt = now;
          lastText = current;
        }

        // Fast fail #1: 18s after send attempt, nothing submitted AND no generation AND no response
        if (!sawSubmit && !sawResponse && elapsed > 18_000) {
          fail(
            `消息已写入 ${PROVIDER} 输入框（触发方式: ${baseline.submitWay}），但网页未开始回复。请切到浏览器标签页确认是否处于引导弹窗/Task模式/需要手动点发送，再重试。`
          );
          return;
        }

        // Fast fail #2: submitted & not generating, yet 45s with zero captured response text
        if (sawSubmit && !sawResponse && !generating && elapsed > 45_000) {
          fail(
            `${PROVIDER} 网页已提交消息，但 45 秒内未抓取到回复内容（可能是新版页面结构变化或账号限流），请切到标签页查看并告知我适配。`
          );
          return;
        }

        // Hard total timeout
        if (elapsed > 230_000) {
          fail("等待网页回复超时（可能遇到额度限制或网络抖动，请检查浏览器标签页）。");
          return;
        }

        const quietFor = now - lastChangeAt;
        if (sawResponse && ((!generating && sawGenerating && quietFor > 1200) || (!sawGenerating && quietFor > 3500))) {
          succeed(lastText);
        }
      };

      observer = new MutationObserver(() => check());
      if (document.body) {
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      }
      // Unthrottled SW-backed loop so Edge's 5-min hidden-tab timer throttling can NEVER freeze polling!
      (async () => {
        await delay(150);
        while (!finished) {
          check();
          if (finished) break;
          await delay(420);
        }
      })();
    });
  }

  function collectResponses(config) {
    if (!config) return [];
    if (config.extractor === "claude") {
      const txt = latestClaudeResponseText();
      return txt ? [txt] : [];
    }
    if (config.extractor === "grok") {
      return collectGrokResponses();
    }
    for (const entry of config.output ?? []) {
      const selector = typeof entry === "string" ? entry : entry.selector;
      const matches = queryAllDeep(selector)
        .filter(isVisible)
        .filter((el) => !el.closest("user-query, [data-testid='user-message'], [data-message-author-role='user']"))
        .map(markdownFromElement)
        .filter(Boolean);
      if (matches.length > 0) return matches;
    }
    return [];
  }

  function collectGrokResponses() {
    const selectors = [
      "[data-testid='assistant-message'] .response-content-markdown",
      "[data-testid='assistant-message']",
      ".response-content-markdown",
      ".message-bubble.assistant",
      "[data-testid='conversation-turn'] .markdown",
      ".message-bubble:not(.user)",
    ];
    for (const sel of selectors) {
      const candidates = queryAllDeep(sel)
        .filter(isVisible)
        .filter((el) => !el.closest("[data-testid='user-message'], [data-message-author-role='user'], .message-bubble.user"));
      const texts = candidates.map(markdownFromElement).filter(Boolean);
      if (texts.length > 0) return texts;
    }
    return [];
  }

  function latestClaudeResponseText() {
    const selector = "[class*='font-claude-response']";
    const blocks = queryAllDeep(selector).filter(isVisible);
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
    const fallback = queryAllDeep("[data-test-render-count]").filter(isVisible).at(-1);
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
      case "br":
        return "\n";
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6":
        return `\n\n${"#".repeat(Number(tag[1]))} ${cleanMarkdown(content())}\n\n`;
      case "p":
      case "div":
      case "section":
      case "article":
        return `\n\n${content()}\n\n`;
      case "strong":
      case "b":
        return `**${cleanMarkdown(content())}**`;
      case "em":
      case "i":
        return `*${cleanMarkdown(content())}*`;
      case "del":
      case "s":
        return `~~${cleanMarkdown(content())}~~`;
      case "code":
        return `\`${node.textContent.replace(/`/g, "\\`")}\``;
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
        return `\n\n${cleanMarkdown(content())
          .split("\n")
          .map((l) => `> ${l}`)
          .join("\n")}\n\n`;
      case "ul":
      case "ol": {
        const ordered = tag === "ol";
        const items = [...node.children].filter((c) => c.tagName?.toLowerCase() === "li");
        return `\n\n${items
          .map((it, idx) => `${ordered ? `${idx + 1}.` : "-"} ${cleanMarkdown(renderMarkdownNode(it))}`)
          .join("\n")}\n\n`;
      }
      case "hr":
        return "\n\n---\n\n";
      default:
        return content();
    }
  }

  function cleanMarkdown(value) {
    return value.replace(/\u00a0/g, " ").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  function isGenerating(config) {
    const selectors = [
      ...(config?.stop ?? []),
      ...(config?.thinking ?? []),
      "button[aria-label*='Stop' i]",
      "button[aria-label*='停止']",
      "button[data-testid*='stop' i]",
      "[data-streaming='true']",
      "[data-is-streaming='true']",
    ];
    return selectors.some((sel) => queryAllDeep(sel).some(isVisible));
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
      const item = queryAllDeep(selector).find(isVisible);
      if (item) return item;
    }
    return null;
  }

  function isVisible(element) {
    if (!(element instanceof HTMLElement)) return false;
    const style = getComputedStyle(element);
    return (
      style.display !== "none" &&
      style.visibility !== "hidden" &&
      !(style.opacity !== "" && Number(style.opacity) === 0) &&
      element.getClientRects().length > 0
    );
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

  function isPlaceholderThinkingText(raw) {
    const cleaned = (raw || "")
      .replace(/^#{1,3}\s*Grok\s*/i, "")
      .replace(/^(正在思考|思考中|Thinking|Thought for\s+\d+\s*[s秒]|搜索中|Searching)\s*[.…]*$/i, "")
      .trim();
    return Boolean(raw && raw.trim()) && cleaned.length === 0;
  }

  function cleanProviderReply(provider, raw) {
    let text = (raw || "").trim();
    if (provider === "grok") {
      text = text
        .replace(/^#{1,3}\s*Grok\s*\n+/i, "")
        .replace(/^(正在思考|思考中|Thinking\.{0,3}|Thought for\s+\d+\s*[s秒])\s*\n+/i, "")
        .trim();
    }
    return text;
  }

  function delay(ms) {
    if (document.visibilityState === "visible" || ms <= 20) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      chrome.runtime.sendMessage({ type: "bridge:wait", ms }).then(done).catch(() => {});
      setTimeout(done, ms + 250);
    });
  }
})();
