const serverUrl = document.querySelector("#serverUrl");
const token = document.querySelector("#token");
const statusEl = document.querySelector("#status");
const dot = document.querySelector("#dot");
const errorEl = document.querySelector("#error");
const providersEl = document.querySelector("#providers");
const pauseBtn = document.querySelector("#pause");

document.querySelector("#save").addEventListener("click", save);
document.querySelector("#reconnect").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "bridge:reconnect" });
  setTimeout(loadState, 250);
});
pauseBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "bridge:toggle-pause" });
  setTimeout(loadState, 120);
});

load();

async function load() {
  const state = await chrome.runtime.sendMessage({ type: "bridge:get-state" });
  serverUrl.value = state.settings.serverUrl;
  token.value = state.settings.token;
  renderState(state);
}

async function loadState() {
  renderState(await chrome.runtime.sendMessage({ type: "bridge:get-state" }));
}

async function save() {
  errorEl.hidden = true;
  try {
    const url = new URL(serverUrl.value.trim());
    if (!["http:", "https:"].includes(url.protocol)) throw new Error("请填写 http://127.0.0.1:3220 格式的本地地址");
    await chrome.storage.local.set({
      serverUrl: url.toString().replace(/\/$/, ""),
      token: token.value.trim(),
    });
    chrome.runtime.sendMessage({ type: "bridge:reconnect" });
    statusEl.textContent = "正在连接本地 AI 协作室…";
    dot.className = "dot pending";
    setTimeout(loadState, 400);
  } catch (cause) {
    errorEl.textContent = cause.message;
    errorEl.hidden = false;
  }
}

function renderState(state) {
  const connected = state.socketState === "connected";
  const paused = state.socketState === "paused" || state.settings.paused;
  statusEl.textContent = connected
    ? "已连接到本地 AI 协作室"
    : paused
      ? "桥接已暂停"
      : state.socketState === "needs-token"
        ? "等待粘贴桥接令牌"
        : "未连接到本地协作室";
  pauseBtn.textContent = paused ? "恢复" : "暂停";
  dot.className = `dot ${connected ? "connected" : paused || state.socketState === "connecting" || state.socketState === "needs-token" ? "pending" : ""}`;

  providersEl.innerHTML = "";
  const openSet = new Set(state.openProviders || []);
  for (const [id, provider] of Object.entries(state.providers)) {
    const btn = document.createElement("button");
    const isOpen = openSet.has(id);
    btn.className = isOpen ? "open" : "";
    btn.innerHTML = `<span>${provider.label}</span><span>${isOpen ? "● 已开" : "打开"}</span>`;
    btn.addEventListener("click", () => chrome.runtime.sendMessage({ type: "bridge:open-provider", provider: id }));
    providersEl.append(btn);
  }

  if (state.lastError) {
    errorEl.textContent = state.lastError;
    errorEl.hidden = false;
  } else {
    errorEl.hidden = true;
  }
}
