// Adapted from RenZekta/AI-Bridge (AGPL-3.0) for local AgentDesk Hub integration.
// Non-focus-stealing background WebSocket bridge with auto-injection, diagnostics,
// cancellation, and disconnect response recovery cache.

const PROVIDERS = {
  chatgpt: { label: "ChatGPT", home: "https://chatgpt.com/", matches: ["https://chatgpt.com/*"] },
  claude: { label: "Claude", home: "https://claude.ai/", matches: ["https://claude.ai/*"] },
  gemini: { label: "Gemini", home: "https://gemini.google.com/app", matches: ["https://gemini.google.com/*"] },
  grok: { label: "Grok", home: "https://grok.com/", matches: ["https://grok.com/*"] },
};

const DEFAULT_SETTINGS = {
  serverUrl: "http://127.0.0.1:3220",
  token: "",
  paused: false,
};

const HEARTBEAT_INTERVAL_MS = 20_000;
const RECONNECT_ALARM = "hub-bridge-reconnect";
const MAX_COMPLETED_RESPONSES = 16;
const COMPLETED_RESPONSE_TTL_MS = 90_000;

let socket = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let socketState = "disconnected";
let lastError = "";
let closingForPause = false;

const leases = new Map(); // reqId -> tabId
const activeRequestMeta = new Map(); // reqId -> { provider, model }
const completedResponses = new Map(); // reqId -> { provider, model, text, pendingDelta, done, error, updatedAt, finishedAt }

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(DEFAULT_SETTINGS);
  await chrome.storage.local.set(existing);
  void protectProviderTabs();
  connect();
});

chrome.runtime.onStartup.addListener(() => {
  void protectProviderTabs();
  connect();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) {
    void protectProviderTabs();
    connect();
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.paused) {
    if (changes.paused.newValue) pauseBridge();
    else connect(true);
    return;
  }
  if (changes.serverUrl || changes.token) connect(true);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "bridge:wait") {
    const ms = Math.max(10, Math.min(Number(message.ms) || 100, 5000));
    setTimeout(() => sendResponse({ ok: true }), ms);
    return true;
  }
  if (message?.type === "bridge:get-state") {
    getState().then(sendResponse);
    return true;
  }
  if (message?.type === "bridge:open-provider") {
    openProvider(message.provider)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "bridge:reconnect") {
    connect(true);
    sendResponse({ ok: true });
    return true;
  }
  if (message?.type === "bridge:toggle-pause") {
    chrome.storage.local.get(DEFAULT_SETTINGS).then(async (settings) => {
      await chrome.storage.local.set({ paused: !settings.paused });
      sendResponse({ ok: true, paused: !settings.paused });
    });
    return true;
  }
  if (message?.type === "bridge:site-message") {
    handleSiteMessage(message.message, sender.tab?.url);
  }
});

chrome.tabs.onRemoved.addListener((closedTabId) => {
  for (const [reqId, leasedTabId] of [...leases]) {
    if (leasedTabId === closedTabId) {
      leases.delete(reqId);
      const meta = activeRequestMeta.get(reqId);
      activeRequestMeta.delete(reqId);
      const errMsg = "对应的 AI 网页标签页已关闭。";
      if (!sendToServer({ type: "bridge:error", id: reqId, provider: meta?.provider, message: errMsg })) {
        cacheResponse(reqId, {
          provider: meta?.provider ?? null,
          model: meta?.model,
          text: "",
          pendingDelta: "",
          done: true,
          error: errMsg,
          finishedAt: Date.now(),
        });
      }
    }
  }
  void reportOpenTabs();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete" || changeInfo.url) {
    if (providerForUrl(changeInfo.url || tab?.url)) {
      void protectTab(tabId);
    }
    void reportOpenTabs();
  }
});

chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 1 });
connect();

function pruneCompletedResponses(now = Date.now()) {
  for (const [reqId, entry] of [...completedResponses.entries()]) {
    const refTime = entry.finishedAt ?? entry.updatedAt ?? 0;
    if (now - refTime > COMPLETED_RESPONSE_TTL_MS) {
      completedResponses.delete(reqId);
    }
  }
  while (completedResponses.size > MAX_COMPLETED_RESPONSES) {
    const oldestKey = completedResponses.keys().next().value;
    if (!oldestKey) break;
    completedResponses.delete(oldestKey);
  }
}

function cacheResponse(reqId, patch) {
  if (typeof reqId !== "string" || !reqId) return;
  const now = Date.now();
  pruneCompletedResponses(now);
  const prev = completedResponses.get(reqId);
  const next = {
    provider: patch.provider ?? prev?.provider ?? null,
    model: patch.model !== undefined ? patch.model : prev?.model,
    text: patch.text !== undefined ? patch.text : (prev?.text ?? ""),
    pendingDelta: patch.pendingDelta !== undefined ? patch.pendingDelta : (prev?.pendingDelta ?? ""),
    done: patch.done !== undefined ? patch.done : Boolean(prev?.done),
    error: patch.error !== undefined ? patch.error : prev?.error,
    updatedAt: now,
    finishedAt: patch.finishedAt !== undefined ? patch.finishedAt : (prev?.finishedAt ?? null),
  };
  // Refresh Map insertion order so eviction removes least recently updated entries
  completedResponses.delete(reqId);
  completedResponses.set(reqId, next);
  pruneCompletedResponses(now);
}

function handleSiteMessage(payload, tabUrl) {
  if (!payload || typeof payload !== "object") return;
  const reqId = typeof payload.id === "string" && payload.id ? payload.id : null;
  const meta = reqId ? activeRequestMeta.get(reqId) : null;
  const provider = providerForUrl(tabUrl) ?? payload.provider ?? meta?.provider ?? null;
  const model = typeof payload.model === "string" ? payload.model : meta?.model;

  if (reqId && (payload.type === "bridge:complete" || payload.type === "bridge:error")) {
    leases.delete(reqId);
    activeRequestMeta.delete(reqId);
  }

  const prev = reqId ? completedResponses.get(reqId) : null;
  if (reqId && prev?.pendingDelta && socket?.readyState === WebSocket.OPEN) {
    const hasFullCompleteText =
      payload.type === "bridge:complete" && typeof payload.text === "string" && payload.text.length > 0;
    if (!hasFullCompleteText && payload.type !== "bridge:error") {
      if (
        sendToServer({
          type: "bridge:chunk",
          id: reqId,
          provider: provider ?? prev.provider,
          text: prev.pendingDelta,
          model: model ?? prev.model,
          recovered: true,
        })
      ) {
        prev.pendingDelta = "";
        prev.updatedAt = Date.now();
      }
    }
  }

  const outbound = { ...payload, provider };
  const sent = sendToServer(outbound);

  if (!reqId) return;

  if (sent) {
    if (payload.type === "bridge:complete" || payload.type === "bridge:error") {
      completedResponses.delete(reqId);
    }
    return;
  }

  // WebSocket is currently disconnected/reconnecting: cache stream progress or completed reply for recovery on reconnect.
  if (payload.type === "bridge:chunk") {
    const chunkText = typeof payload.text === "string" ? payload.text : "";
    if (!chunkText) return;
    cacheResponse(reqId, {
      provider,
      model,
      text: `${prev?.text ?? ""}${chunkText}`,
      pendingDelta: `${prev?.pendingDelta ?? ""}${chunkText}`,
      done: false,
      finishedAt: null,
    });
  } else if (payload.type === "bridge:complete") {
    const hasFullText = typeof payload.text === "string" && payload.text.length > 0;
    cacheResponse(reqId, {
      provider,
      model,
      text: hasFullText ? payload.text : "",
      pendingDelta: hasFullText ? "" : (prev?.pendingDelta ?? ""),
      done: true,
      error: undefined,
      finishedAt: Date.now(),
    });
  } else if (payload.type === "bridge:error") {
    cacheResponse(reqId, {
      provider,
      model,
      text: "",
      pendingDelta: "",
      done: true,
      error: typeof payload.message === "string" && payload.message ? payload.message : "网页生成失败",
      finishedAt: Date.now(),
    });
  }
}

function flushCompletedResponses() {
  pruneCompletedResponses();
  if (socket?.readyState !== WebSocket.OPEN || completedResponses.size === 0) return;

  for (const [reqId, entry] of [...completedResponses.entries()]) {
    if (entry.error) {
      if (
        sendToServer({
          type: "bridge:error",
          id: reqId,
          provider: entry.provider,
          message: entry.error,
          recovered: true,
        })
      ) {
        completedResponses.delete(reqId);
      }
      continue;
    }

    if (entry.done) {
      if (entry.pendingDelta) {
        if (
          !sendToServer({
            type: "bridge:chunk",
            id: reqId,
            provider: entry.provider,
            text: entry.pendingDelta,
            model: entry.model,
            recovered: true,
          })
        ) {
          continue;
        }
        entry.pendingDelta = "";
        entry.updatedAt = Date.now();
      }
      if (
        sendToServer({
          type: "bridge:complete",
          id: reqId,
          provider: entry.provider,
          text: entry.text,
          model: entry.model,
          recovered: true,
        })
      ) {
        completedResponses.delete(reqId);
      }
      continue;
    }

    if (entry.pendingDelta) {
      if (
        sendToServer({
          type: "bridge:chunk",
          id: reqId,
          provider: entry.provider,
          text: entry.pendingDelta,
          model: entry.model,
          recovered: true,
        })
      ) {
        entry.pendingDelta = "";
        entry.updatedAt = Date.now();
      }
    }
  }
}

async function connect(force = false) {
  clearTimeout(reconnectTimer);
  closingForPause = false;
  if (socket && !force && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  if (socket) {
    stopHeartbeat();
    socket.onclose = null;
    socket.close();
    socket = null;
  }
  const settings = await chrome.storage.local.get(DEFAULT_SETTINGS);
  if (settings.paused) {
    socketState = "paused";
    lastError = "";
    updateBadge();
    return;
  }
  if (!settings.token.trim()) {
    socketState = "needs-token";
    lastError = "请从 AgentDesk「设置 → 国外网页扩展桥」复制令牌粘贴到下方。";
    updateBadge();
    return;
  }
  let endpoint;
  try {
    endpoint = toWebSocketUrl(settings.serverUrl, settings.token);
  } catch {
    socketState = "disconnected";
    lastError = "本地服务地址格式无效。";
    updateBadge();
    return;
  }
  socketState = "connecting";
  lastError = "";
  updateBadge();
  try {
    socket = new WebSocket(endpoint);
  } catch (error) {
    scheduleReconnect(error.message);
    return;
  }
  socket.onopen = async () => {
    socketState = "connected";
    lastError = "";
    const openProviders = await listOpenProviders();
    sendToServer({
      type: "bridge:hello",
      clientId: chrome.runtime.id,
      version: chrome.runtime.getManifest().version,
      providers: Object.keys(PROVIDERS),
      openProviders,
    });
    flushCompletedResponses();
    startHeartbeat();
    updateBadge();
  };
  socket.onmessage = (event) => {
    try {
      handleServerMessage(JSON.parse(event.data));
    } catch {
      lastError = "收到本地服务无效消息。";
    }
  };
  socket.onerror = () => {
    lastError = "无法连接到本地 AgentDesk（请确认 3220 服务已启动）。";
  };
  socket.onclose = () => {
    stopHeartbeat();
    socket = null;
    if (closingForPause) return;
    socketState = "disconnected";
    updateBadge();
    scheduleReconnect(lastError || "连接已断开，正在重连…");
  };
}

function scheduleReconnect(error) {
  lastError = error;
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(async () => {
    const settings = await chrome.storage.local.get(DEFAULT_SETTINGS);
    if (!settings.paused) connect(true);
  }, 3000);
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(async () => {
    if (socket?.readyState !== WebSocket.OPEN) return stopHeartbeat();
    pruneCompletedResponses();
    const openProviders = await listOpenProviders();
    sendToServer({ type: "bridge:ping", at: Date.now(), openProviders });
  }, HEARTBEAT_INTERVAL_MS);
}

function stopHeartbeat() {
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

function pauseBridge() {
  closingForPause = true;
  clearTimeout(reconnectTimer);
  stopHeartbeat();
  socketState = "paused";
  lastError = "";
  if (socket) {
    socket.onclose = null;
    socket.close();
    socket = null;
  }
  updateBadge();
}

async function protectTab(tabId) {
  if (!tabId) return;
  try {
    // Purely local Edge/Chrome flag: stops Sleeping Tabs / Memory Saver from discarding this AI tab (zero network traffic!)
    await chrome.tabs.update(tabId, { autoDiscardable: false });
  } catch {
    /* tab may already be closed */
  }
}

async function protectProviderTabs() {
  for (const item of Object.values(PROVIDERS)) {
    try {
      const tabs = await chrome.tabs.query({ url: item.matches });
      for (const tab of tabs) {
        if (tab.id && tab.autoDiscardable !== false) {
          void protectTab(tab.id);
        }
      }
    } catch {
      /* ignore */
    }
  }
}

function waitForTabComplete(tabId, timeoutMs = 15_000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpd);
      setTimeout(() => resolve(ok), ok ? 1200 : 0);
    };
    const onUpd = (id, info) => {
      if (id === tabId && info.status === "complete") finish(true);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs
      .get(tabId)
      .then((t) => {
        if (t && t.status === "complete" && !t.discarded) finish(true);
      })
      .catch(() => finish(false));
  });
}

async function wakeProviderTab(provider) {
  const item = PROVIDERS[provider];
  if (!item) return { ok: false, error: "未知的 AI 平台" };
  const existing = await findTargetTab(provider);
  if (existing?.id) {
    const wasDiscarded = Boolean(existing.discarded);
    await protectTab(existing.id);
    await chrome.tabs.reload(existing.id);
    await waitForTabComplete(existing.id, 15_000);
    await protectTab(existing.id);
    try {
      if (chrome.scripting?.executeScript) {
        await chrome.scripting.executeScript({ target: { tabId: existing.id }, files: ["content.js"] });
      }
    } catch {
      /* content.js may already be injected */
    }
    const openProviders = await listOpenProviders();
    return { ok: true, action: wasDiscarded ? "woke-discarded" : "reloaded", openProviders };
  }
  const created = await chrome.tabs.create({ url: item.home, active: false });
  if (created?.id) {
    await protectTab(created.id);
    await waitForTabComplete(created.id, 15_000);
    await protectTab(created.id);
  }
  const openProviders = await listOpenProviders();
  return { ok: true, action: "opened", openProviders };
}

async function sendMessageWithAutoInject(tabId, payload) {
  try {
    return await chrome.tabs.sendMessage(tabId, payload);
  } catch {
    if (chrome.scripting?.executeScript) {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
      return await chrome.tabs.sendMessage(tabId, payload);
    }
    throw new Error("content_script_unavailable");
  }
}

async function handleServerMessage(message) {
  if (message?.type === "bridge:pong") return;
  if (message?.type === "bridge:wake" && typeof message.id === "string" && typeof message.provider === "string") {
    try {
      const res = await wakeProviderTab(message.provider);
      sendToServer({ type: "bridge:wake-result", id: message.id, provider: message.provider, ...res });
    } catch (error) {
      sendToServer({
        type: "bridge:wake-result",
        id: message.id,
        provider: message.provider,
        ok: false,
        error: String(error?.message || error),
      });
    }
    return;
  }
  if (message?.type === "bridge:cancel" && typeof message.id === "string") {
    const tabId = leases.get(message.id);
    leases.delete(message.id);
    activeRequestMeta.delete(message.id);
    completedResponses.delete(message.id);
    if (tabId) {
      chrome.tabs.sendMessage(tabId, { type: "bridge:cancel", id: message.id }).catch(() => {});
    }
    return;
  }
  if (message?.type === "bridge:inspect" && typeof message.id === "string") {
    const tab = await findTargetTab(message.provider);
    if (!tab?.id) {
      sendToServer({
        type: "bridge:inspect-result",
        id: message.id,
        provider: message.provider,
        info: { error: "tab_not_found" },
      });
      return;
    }
    try {
      const info = await sendMessageWithAutoInject(tab.id, { type: "bridge:inspect" });
      sendToServer({
        type: "bridge:inspect-result",
        id: message.id,
        provider: message.provider,
        info: { ...info, tabActive: tab.active, tabDiscarded: tab.discarded, tabStatus: tab.status },
      });
    } catch (error) {
      sendToServer({
        type: "bridge:inspect-result",
        id: message.id,
        provider: message.provider,
        info: { error: String(error?.message || error), tabDiscarded: tab.discarded, tabUrl: tab.url },
      });
    }
    return;
  }
  if (message?.type === "bridge:list-models" && typeof message.id === "string") {
    const tab = await findTargetTab(message.provider);
    if (!tab?.id || tab.discarded) {
      sendToServer({ type: "bridge:models", id: message.id, provider: message.provider, models: [] });
      return;
    }
    try {
      const res = await sendMessageWithAutoInject(tab.id, { type: "bridge:list-models" });
      sendToServer({
        type: "bridge:models",
        id: message.id,
        provider: message.provider,
        models: Array.isArray(res?.models) ? res.models : [],
        activeModel: typeof res?.activeModel === "string" ? res.activeModel : undefined,
      });
    } catch {
      sendToServer({ type: "bridge:models", id: message.id, provider: message.provider, models: [] });
    }
    return;
  }
  if (message?.type !== "bridge:run" || typeof message.id !== "string") return;
  const tab = await findTargetTab(message.provider, new Set(leases.values()));
  if (!tab?.id) {
    const label = PROVIDERS[message.provider]?.label ?? message.provider ?? "AI";
    const anyTab = await findTargetTab(message.provider);
    sendToServer(
      anyTab?.id
        ? { type: "bridge:error", id: message.id, message: `${label} 标签页正在处理另一条请求，请稍后再试。` }
        : {
            type: "bridge:error",
            id: message.id,
            message: `未检测到已打开的 ${label} 标签页，请在浏览器中打开并登录 ${PROVIDERS[message.provider]?.home ?? ""}`,
          }
    );
    return;
  }
  await protectTab(tab.id);
  if (tab.discarded) {
    // Auto-wake discarded tab on demand (ONLY when user sends a real message, never in idle background!)
    try {
      await chrome.tabs.reload(tab.id);
      await waitForTabComplete(tab.id, 15_000);
      await protectTab(tab.id);
    } catch {
      const label = PROVIDERS[message.provider]?.label ?? message.provider ?? "AI";
      sendToServer({
        type: "bridge:error",
        id: message.id,
        message: `${label} 标签页已休眠且自动唤醒失败，请在电源弹窗点一下「唤醒网页」或在电脑 Edge 切到该标签页重试。`,
      });
      return;
    }
  }
  const reqModel = typeof message.model === "string" ? message.model : undefined;
  leases.set(message.id, tab.id);
  activeRequestMeta.set(message.id, { provider: message.provider, model: reqModel });
  completedResponses.delete(message.id);
  const runPayload = {
    type: "bridge:run",
    id: message.id,
    prompt: message.prompt,
    model: reqModel,
  };
  try {
    await sendMessageWithAutoInject(tab.id, runPayload);
  } catch {
    // One on-demand reload fallback if tab script detached after long idle
    try {
      await chrome.tabs.reload(tab.id);
      await waitForTabComplete(tab.id, 15_000);
      await protectTab(tab.id);
      await sendMessageWithAutoInject(tab.id, runPayload);
    } catch {
      leases.delete(message.id);
      activeRequestMeta.delete(message.id);
      sendToServer({
        type: "bridge:error",
        id: message.id,
        message: `${PROVIDERS[message.provider]?.label ?? message.provider} 标签页脚本尚未就绪，请点电源弹窗的「唤醒网页」或刷新该网页标签后重试。`,
      });
    }
  }
}

async function listOpenProviders() {
  const found = [];
  for (const [id, item] of Object.entries(PROVIDERS)) {
    const tabs = await chrome.tabs.query({ url: item.matches });
    if (tabs.length > 0) {
      found.push(id);
      for (const t of tabs) {
        if (t.id && t.autoDiscardable !== false) void protectTab(t.id);
      }
    }
  }
  return found;
}

async function reportOpenTabs() {
  if (socket?.readyState !== WebSocket.OPEN) return;
  const openProviders = await listOpenProviders();
  sendToServer({ type: "bridge:tabs", openProviders });
}

async function findTargetTab(requestedProvider, excludeTabIds = new Set()) {
  const patterns = requestedProvider ? PROVIDERS[requestedProvider]?.matches : null;
  if (!patterns?.length) return null;
  const tabs = await chrome.tabs.query({ url: patterns });
  return (
    tabs
      .filter((tab) => !excludeTabIds.has(tab.id))
      .sort(
        (left, right) =>
          Number(!left.discarded) - Number(!right.discarded) ||
          Number(Boolean(right.active)) - Number(Boolean(left.active)) ||
          Number(Boolean(right.highlighted)) - Number(Boolean(left.highlighted))
      )[0] ?? null
  );
}

function sendToServer(message) {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

function toWebSocketUrl(serverUrl, token) {
  const url = new URL(serverUrl.trim());
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/api/bridge/ws";
  url.search = "";
  url.searchParams.set("token", token.trim());
  if (chrome.runtime?.id) {
    url.searchParams.set("clientId", chrome.runtime.id);
  }
  return url.toString();
}

async function openProvider(provider) {
  const item = PROVIDERS[provider];
  if (!item) throw new Error("未知的 AI 平台");
  const existing = await chrome.tabs.query({ url: item.matches });
  if (existing[0]?.id) {
    await chrome.tabs.update(existing[0].id, { active: true });
    await chrome.windows.update(existing[0].windowId, { focused: true });
    return;
  }
  await chrome.tabs.create({ url: item.home, active: true });
}

function providerForUrl(url) {
  if (!url) return null;
  return (
    Object.entries(PROVIDERS).find(([, item]) =>
      item.matches.some((pattern) => url.startsWith(pattern.replace("*", "")))
    )?.[0] ?? null
  );
}

async function getState() {
  const settings = await chrome.storage.local.get(DEFAULT_SETTINGS);
  const openProviders = await listOpenProviders();
  return { settings, socketState, lastError, providers: PROVIDERS, openProviders };
}

function updateBadge() {
  const text =
    socketState === "connected" ? "ON" : socketState === "paused" ? "停" : socketState === "needs-token" ? "!" : "×";
  const color =
    socketState === "connected"
      ? "#16794a"
      : socketState === "paused" || socketState === "needs-token"
        ? "#b7791f"
        : "#a73737";
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
}
