// Adapted from RenZekta/AI-Bridge (AGPL-3.0) for local AI 协作室 Hub integration.
// Non-focus-stealing background WebSocket bridge with auto-injection, diagnostics, and cancellation.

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
let socket = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let socketState = "disconnected";
let lastError = "";
let closingForPause = false;
const leases = new Map(); // jobId -> tabId

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(DEFAULT_SETTINGS);
  await chrome.storage.local.set(existing);
  void setupDoubaoUaRules();
  void protectProviderTabs();
  connect();
});

chrome.runtime.onStartup.addListener(() => {
  void setupDoubaoUaRules();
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
    const provider = providerForUrl(sender.tab?.url);
    const payload = message.message;
    if ((payload?.type === "bridge:complete" || payload?.type === "bridge:error") && typeof payload.id === "string") {
      leases.delete(payload.id);
    }
    sendToServer({ ...payload, provider });
  }
});

chrome.tabs.onRemoved.addListener((closedTabId) => {
  for (const [jobId, leasedTabId] of [...leases]) {
    if (leasedTabId === closedTabId) {
      leases.delete(jobId);
      sendToServer({ type: "bridge:error", id: jobId, message: "对应的 AI 网页标签页已关闭。" });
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
void setupDoubaoUaRules();
connect();

async function setupDoubaoUaRules() {
  if (!chrome.declarativeNetRequest?.updateDynamicRules) return;
  const ua =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 SamanthaDoubao/2.33.5";
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [1001, 1002],
      addRules: [
        {
          id: 1001,
          priority: 1,
          action: {
            type: "modifyHeaders",
            requestHeaders: [{ header: "user-agent", operation: "set", value: ua }],
          },
          condition: {
            urlFilter: "||www.doubao.com/pc/agent-explore",
            resourceTypes: ["main_frame", "sub_frame", "xmlhttprequest"],
          },
        },
        {
          id: 1002,
          priority: 1,
          action: {
            type: "modifyHeaders",
            requestHeaders: [{ header: "user-agent", operation: "set", value: ua }],
          },
          condition: {
            urlFilter: "||www.doubao.com/alice/",
            resourceTypes: ["xmlhttprequest"],
          },
        },
      ],
    });
  } catch {
    /* ignore if permission not granted yet */
  }
}

async function runWebCheckinInEdge(target) {
  await setupDoubaoUaRules();
  if (target === "doubao") {
    const existing = await chrome.tabs.query({ url: ["https://www.doubao.com/pc/agent-explore*"] });
    let tabId = existing[0]?.id;
    let created = false;
    if (!tabId) {
      const tab = await chrome.tabs.create({ url: "https://www.doubao.com/pc/agent-explore", active: false });
      tabId = tab?.id;
      created = true;
    }
    if (!tabId) return { ok: false, target, claimedNow: false, alreadyClaimed: false, message: "无法打开豆包活动页标签" };
    await waitForTabComplete(tabId, 15_000);
    await new Promise((r) => setTimeout(r, 1200));
    try {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        func: async () => {
          const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ");
          const hasLoginBtn = Array.from(document.querySelectorAll("button, a")).some((el) =>
            /^(登录|立即登录|登录\/注册)$/.test((el.textContent || "").trim())
          );
          // 1. Try official in-page launch/checkin API using Edge's logged-in session + SamanthaDoubao UA rule
          try {
            const launchRes = await fetch("/alice/user/launch", {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: "{}",
            });
            if (launchRes.ok) {
              const launchJson = await launchRes.json().catch(() => null);
              const launchStr = JSON.stringify(launchJson || {});
              const sceneMatch = /"campaign_group_code"\s*:\s*"([^"]+)"/.exec(launchStr) || /"scene"\s*:\s*"([^"]*checkin[^"]*)"/i.exec(launchStr);
              if (sceneMatch && sceneMatch[1]) {
                const chkRes = await fetch("/alice/ug/campaign/landing/checkin", {
                  method: "POST",
                  credentials: "include",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ scene: sceneMatch[1] }),
                });
                const chkJson = await chkRes.json().catch(() => null);
                const chkStr = JSON.stringify(chkJson || {});
                if (chkRes.ok && (chkJson?.code === 0 || /success|ok|已签/i.test(chkStr))) {
                  const already = /already|已签|重复|completed/i.test(chkStr);
                  return {
                    ok: true,
                    claimedNow: !already,
                    alreadyClaimed: already,
                    message: already ? "豆包今日已签到（免开客户端）" : "🎉 豆包每日签到领取成功（免开客户端）",
                  };
                }
              }
            }
          } catch {
            /* fall through to DOM interaction */
          }

          // 2. Fallback: inspect/click visible check-in button on /pc/agent-explore
          if (/今日已签|已签到|明日再来|今天已领|已领取今日/.test(bodyText)) {
            return { ok: true, claimedNow: false, alreadyClaimed: true, message: "豆包今日已签到（活动页已确认）" };
          }
          const buttons = Array.from(document.querySelectorAll("button, [role='button'], div, span")).filter((el) => {
            const t = (el.textContent || "").trim();
            return t.length >= 2 && t.length <= 12 && /^(立即签到|去签到|签到领|点击签到|立即领取|一键领取|领取额度|签到)$/.test(t);
          });
          if (buttons.length > 0) {
            buttons[0].click();
            await new Promise((r) => setTimeout(r, 1500));
            const afterText = (document.body?.innerText || "").replace(/\s+/g, " ");
            if (/已签|已领|成功|明日再来/.test(afterText)) {
              return { ok: true, claimedNow: true, alreadyClaimed: false, message: "🎉 豆包活动页已自动点击签到成功！" };
            }
            return { ok: true, claimedNow: true, alreadyClaimed: false, message: "已点击豆包签到按钮，请留意额度到账" };
          }
          if (hasLoginBtn) {
            return {
              ok: false,
              claimedNow: false,
              alreadyClaimed: false,
              needsLogin: true,
              message: "请先在电脑 Edge 登录一次 www.doubao.com（登录后即可免手填自动领取）",
            };
          }
          return {
            ok: false,
            claimedNow: false,
            alreadyClaimed: false,
            message: "豆包活动页未发现可点击签到按钮（可能今日已领或活动入口已变更）",
          };
        },
      });
      if (created && !result?.needsLogin) {
        chrome.tabs.remove(tabId).catch(() => {});
      }
      return { target, ...(result || { ok: false, claimedNow: false, alreadyClaimed: false, message: "豆包签到脚本无返回" }) };
    } catch (error) {
      if (created) chrome.tabs.remove(tabId).catch(() => {});
      return {
        ok: false,
        target,
        claimedNow: false,
        alreadyClaimed: false,
        message: `豆包签到出错：${String(error?.message || error)}`,
      };
    }
  }

  // target === "trae"
  const existing = await chrome.tabs.query({ url: ["https://www.trae.cn/*"] });
  let tabId = existing[0]?.id;
  let created = false;
  if (!tabId) {
    const tab = await chrome.tabs.create({ url: "https://www.trae.cn/", active: false });
    tabId = tab?.id;
    created = true;
  }
  if (!tabId) return { ok: false, target, claimedNow: false, alreadyClaimed: false, message: "无法打开 TRAE CN 网页标签" };
  await waitForTabComplete(tabId, 15_000);
  await new Promise((r) => setTimeout(r, 1000));
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: async () => {
        const headers = { "Content-Type": "application/json" };
        // Extract session token/deviceId from localStorage if web session stores them
        try {
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i) || "";
            const v = localStorage.getItem(k) || "";
            if (/device.?id/i.test(k) && v && v.length < 120) headers["x-device-id"] = v.replace(/^"|"$/g, "");
            if (/token|jwt|auth/i.test(k) && v.includes("eyJ")) {
              const m = /(eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/.exec(v);
              if (m) headers["Authorization"] = `Bearer ${m[1]}`;
            }
          }
        } catch {
          /* ignore */
        }

        try {
          const stRes = await fetch("https://api.trae.cn/trae/api/v2/ug/checkin_credits/status", {
            method: "GET",
            credentials: "include",
            headers,
          });
          if (stRes.status === 401 || stRes.status === 403) {
            return {
              ok: false,
              claimedNow: false,
              alreadyClaimed: false,
              needsLogin: true,
              message: "请先在电脑 Edge 登录一次 www.trae.cn（登录后即可免开客户端领取）",
            };
          }
          const stJson = await stRes.json().catch(() => null);
          const stStr = JSON.stringify(stJson || {});
          if (stRes.ok && (stJson?.data?.checked_in === true || stJson?.data?.today_checked_in === true || /"checked_in"\s*:\s*true/i.test(stStr))) {
            return { ok: true, claimedNow: false, alreadyClaimed: true, message: "TRAE CN 今日已签到" };
          }
          if (stRes.ok && stJson) {
            const clRes = await fetch("https://api.trae.cn/trae/api/v2/ug/checkin_credits/claim", {
              method: "POST",
              credentials: "include",
              headers,
              body: "{}",
            });
            const clJson = await clRes.json().catch(() => null);
            const clStr = JSON.stringify(clJson || {});
            if (clRes.ok && (clJson?.code === 0 || /success|ok|credit/i.test(clStr))) {
              const already = /already|已签|重复/i.test(clStr);
              return {
                ok: true,
                claimedNow: !already,
                alreadyClaimed: already,
                message: already ? "TRAE CN 今日已签到" : "🎉 TRAE CN 每日签到成功 +100 积分！",
              };
            }
          }
        } catch {
          /* fall through */
        }

        return {
          ok: false,
          claimedNow: false,
          alreadyClaimed: false,
          needsLogin: true,
          message: "TRAE CN 网页会话暂未授权签到接口（请先在 Edge 登录 www.trae.cn 或在 TRAE 客户端点一下左下角签到）",
        };
      },
    });
    if (created && !result?.needsLogin) {
      chrome.tabs.remove(tabId).catch(() => {});
    }
    return { target, ...(result || { ok: false, claimedNow: false, alreadyClaimed: false, message: "TRAE CN 签到脚本无返回" }) };
  } catch (error) {
    if (created) chrome.tabs.remove(tabId).catch(() => {});
    return {
      ok: false,
      target,
      claimedNow: false,
      alreadyClaimed: false,
      message: `TRAE CN 签到出错：${String(error?.message || error)}`,
    };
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
    lastError = "请从 AI 协作室「设置 → 浏览器扩展桥」复制令牌粘贴到下方。";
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
    leases.clear();
    const openProviders = await listOpenProviders();
    sendToServer({
      type: "bridge:hello",
      clientId: chrome.runtime.id,
      version: chrome.runtime.getManifest().version,
      providers: Object.keys(PROVIDERS),
      openProviders,
    });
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
    lastError = "无法连接到本地 AI 协作室（请确认 3220 服务已启动）。";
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
    chrome.tabs.get(tabId).then((t) => {
      if (t && t.status === "complete" && !t.discarded) finish(true);
    }).catch(() => finish(false));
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
  if (message?.type === "bridge:checkin" && typeof message.id === "string") {
    const target = message.target === "trae" ? "trae" : "doubao";
    try {
      const res = await runWebCheckinInEdge(target);
      sendToServer({ type: "bridge:checkin-result", id: message.id, ...res });
    } catch (error) {
      sendToServer({
        type: "bridge:checkin-result",
        id: message.id,
        target,
        ok: false,
        claimedNow: false,
        alreadyClaimed: false,
        message: String(error?.message || error),
      });
    }
    return;
  }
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
    if (tabId) {
      chrome.tabs.sendMessage(tabId, { type: "bridge:cancel", id: message.id }).catch(() => {});
    }
    return;
  }
  if (message?.type === "bridge:inspect" && typeof message.id === "string") {
    const tab = await findTargetTab(message.provider);
    if (!tab?.id) {
      sendToServer({ type: "bridge:inspect-result", id: message.id, provider: message.provider, info: { error: "tab_not_found" } });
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
        : { type: "bridge:error", id: message.id, message: `未检测到已打开的 ${label} 标签页，请在浏览器中打开并登录 ${PROVIDERS[message.provider]?.home ?? ""}` }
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
  leases.set(message.id, tab.id);
  const runPayload = {
    type: "bridge:run",
    id: message.id,
    prompt: message.prompt,
    model: typeof message.model === "string" ? message.model : undefined,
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
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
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
  const text = socketState === "connected" ? "ON" : socketState === "paused" ? "停" : socketState === "needs-token" ? "!" : "×";
  const color =
    socketState === "connected"
      ? "#16794a"
      : socketState === "paused" || socketState === "needs-token"
        ? "#b7791f"
        : "#a73737";
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
}
