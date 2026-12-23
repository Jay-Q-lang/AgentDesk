import { useEffect, useState } from "react";
import { Check, Copy, Globe, Lock, Moon, Shield, Smartphone, Sun, X } from "lucide-react";
import type { AgentConfig, AgentId, AgentPowerState, EgressIpInfo } from "../../../server/types";
import { api, copyText, type HubSettings, type NetworkInfo } from "../api/client";
import { AgentBrandIcon } from "./PowerPopover";

export function SettingsModal({
  open,
  onClose,
  settings,
  networkInfo,
  agents,
  egressIp,
  checkingIp,
  onCheckIp,
  onTogglePower,
  onRefreshSettings,
  onToast,
}: {
  open: boolean;
  onClose: () => void;
  settings: HubSettings | null;
  networkInfo: NetworkInfo | null;
  agents: AgentConfig[];
  egressIp: EgressIpInfo | null;
  checkingIp: boolean;
  onCheckIp: () => void;
  onTogglePower: (id: AgentId, power: AgentPowerState) => void;
  onRefreshSettings: () => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const [tab, setTab] = useState<"agents" | "mobile" | "general">("agents");
  const [newPin, setNewPin] = useState("");
  const [workDirDraft, setWorkDirDraft] = useState(settings?.defaultWorkDir ?? "D:\\work\\openclaw-hub\\workspace");
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);

  useEffect(() => {
    if (settings?.defaultWorkDir) {
      setWorkDirDraft(settings.defaultWorkDir);
    }
  }, [settings?.defaultWorkDir]);

  if (!open || !settings) return null;

  const saveTheme = async (theme: "light" | "dark") => {
    await api.patchSettings({ theme });
    await onRefreshSettings();
  };

  const togglePowerOffBoot = async () => {
    await api.patchSettings({ powerOffAllOnBoot: !settings.powerOffAllOnBoot });
    await onRefreshSettings();
    onToast(!settings.powerOffAllOnBoot ? "已开启：每次重启所有 AI 默认断电" : "已切换：重启保留国内 AI 开关状态（零开机探测）");
  };

  const savePin = async () => {
    if (newPin.trim().length < 4) {
      onToast("口令至少 4 位");
      return;
    }
    try {
      await api.patchSettings({ newPin: newPin.trim() });
      setNewPin("");
      await onRefreshSettings();
      onToast("远程访问口令已更新");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "修改失败");
    }
  };

  const saveWorkDir = async () => {
    try {
      await api.patchSettings({ defaultWorkDir: workDirDraft.trim() });
      await onRefreshSettings();
      onToast("默认工作目录已更新");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "保存失败");
    }
  };

  const copyAddr = async (url: string) => {
    if (await copyText(url)) {
      setCopiedUrl(url);
      window.setTimeout(() => setCopiedUrl(null), 1500);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-[2px]" onClick={onClose}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl"
        style={{ background: "var(--hub-surface)", boxShadow: "var(--hub-shadow-popover)" }}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b px-5 py-3.5" style={{ borderColor: "var(--hub-border-subtle)" }}>
          <h2 className="text-[15px] font-semibold">设置与安全总控</h2>
          <button type="button" onClick={onClose} className="rounded-lg p-1 hover:bg-[var(--hub-surface-hover)]">
            <X size={16} />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex gap-1 border-b px-5 pt-2" style={{ borderColor: "var(--hub-border-subtle)" }}>
          {(
            [
              ["agents", "AI 与防封号总闸", Shield],
              ["mobile", "手机 / Tailscale 联动", Smartphone],
              ["general", "外观与工作区", Sun],
            ] as const
          ).map(([key, label, Icon]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className="inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs font-medium transition-colors"
              style={
                tab === key
                  ? { borderColor: "var(--hub-accent)", color: "var(--hub-accent)" }
                  : { borderColor: "transparent", color: "var(--hub-text-muted)" }
              }
            >
              <Icon size={13} />
              {label}
            </button>
          ))}
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-5 text-xs">
          {tab === "agents" && (
            <div className="space-y-4">
              <div className="space-y-2">
                {agents.map((a) => (
                  <div
                    key={a.id}
                    className="flex items-center justify-between rounded-xl border p-3"
                    style={{ borderColor: "var(--hub-border)", background: a.locked ? "var(--hub-surface-soft)" : "var(--hub-surface)" }}
                  >
                    <div className="flex items-center gap-2.5">
                      <AgentBrandIcon id={a.id} size={28} />
                      <div>
                        <div className="flex items-center gap-1.5 font-semibold">
                          <span>{a.name}</span>
                          <span className="rounded px-1.5 py-0.5 text-[10px] font-normal" style={{ background: "var(--hub-surface-soft)", color: "var(--hub-text-secondary)" }}>
                            {a.group === "worker" ? "干将组" : "大脑组"}
                          </span>
                        </div>
                        <div className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                          {a.locked ? "防封号安全锁定 · 物理断电、零探测、零联网" : `当前模式：${a.capability === "work_chat" ? "Work+Chat" : "纯 Chat"}`}
                        </div>
                      </div>
                    </div>
                    {a.locked ? (
                      <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium" style={{ background: "var(--hub-warn-soft)", color: "var(--hub-warn)" }}>
                        <Lock size={11} />
                        已锁定
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onTogglePower(a.id, a.power === "on" ? "off" : "on")}
                        className="rounded-xl px-3 py-1.5 text-xs font-medium text-white"
                        style={{ background: a.power === "on" ? "var(--hub-emerald)" : "var(--hub-text-muted)" }}
                      >
                        {a.power === "on" ? "已启动（点此断电）" : "已断电（点此启动）"}
                      </button>
                    )}
                  </div>
                ))}
              </div>

              <label className="flex cursor-pointer items-center justify-between rounded-xl border p-3" style={{ borderColor: "var(--hub-border)" }}>
                <div>
                  <div className="font-medium">服务重启时全部强制断电</div>
                  <div className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                    默认关闭（选项 B）：外网 AI 永远锁死，国内豆包/WorkBuddy 记住开关但开机零探测联网
                  </div>
                </div>
                <input type="checkbox" checked={settings.powerOffAllOnBoot} onChange={() => void togglePowerOffBoot()} />
              </label>

              <div className="flex items-center justify-between rounded-xl border p-3" style={{ borderColor: "var(--hub-border)" }}>
                <div>
                  <div className="font-medium">本机当前出口 IP（仅手动点击时查询）</div>
                  <div className="mt-0.5 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                    {egressIp
                      ? `${egressIp.ip} · ${[egressIp.country, egressIp.region, egressIp.city].filter(Boolean).join(" / ")} (${egressIp.org ?? ""})`
                      : "尚未查询"}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={checkingIp}
                  onClick={onCheckIp}
                  className="inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 font-medium hover:bg-[var(--hub-surface-hover)]"
                  style={{ borderColor: "var(--hub-border)" }}
                >
                  <Globe size={13} className={checkingIp ? "animate-spin" : ""} />
                  {checkingIp ? "查询中..." : "查出口 IP"}
                </button>
              </div>
            </div>
          )}

          {tab === "mobile" && networkInfo && (
            <div className="space-y-4">
              <div className="flex flex-col gap-4 rounded-2xl border p-4 sm:flex-row sm:items-center" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}>
                <div
                  className="shrink-0 overflow-hidden rounded-xl bg-white p-2 shadow-sm"
                  dangerouslySetInnerHTML={{ __html: networkInfo.qrSvg }}
                />
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="text-sm font-semibold">手机扫码直连（支持 PWA 添加到主屏幕）</div>
                  <p className="text-[11px] leading-relaxed" style={{ color: "var(--hub-text-secondary)" }}>
                    手机和电脑同时开着 Tailscale，扫码或输入下方地址即可随时访问同一个群和产物；在 Safari / Chrome 菜单点「添加到主屏幕」即获得独立全屏 App 体验。
                  </p>
                  <div className="space-y-1.5">
                    {networkInfo.tailscaleUrls.map((u) => (
                      <div key={u} className="flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}>
                        <span className="truncate font-mono text-[11px]">
                          <strong style={{ color: "var(--hub-emerald)" }}>[Tailscale]</strong> {u}
                        </span>
                        <button type="button" onClick={() => void copyAddr(u)} style={{ color: "var(--hub-accent)" }}>
                          {copiedUrl === u ? <Check size={13} /> : <Copy size={13} />}
                        </button>
                      </div>
                    ))}
                    {networkInfo.lanUrls.map((u) => (
                      <div key={u} className="flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5" style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface)" }}>
                        <span className="truncate font-mono text-[11px]">
                          <strong style={{ color: "var(--hub-text-muted)" }}>[局域网]</strong> {u}
                        </span>
                        <button type="button" onClick={() => void copyAddr(u)} style={{ color: "var(--hub-accent)" }}>
                          {copiedUrl === u ? <Check size={13} /> : <Copy size={13} />}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              <div className="rounded-xl border p-3.5" style={{ borderColor: "var(--hub-border)" }}>
                <div className="font-semibold">远程访问口令 (PIN)</div>
                <p className="mt-1 text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                  电脑本机访问 127.0.0.1 免密；手机经 Tailscale 或局域网连接时需输入此口令（防同网陌生人调用本机 CLI）。
                </p>
                {settings.directLoopback && settings.accessPin && (
                  <div className="mt-2 flex items-center gap-2">
                    <span className="rounded-lg px-3 py-1.5 font-mono text-sm font-bold tracking-widest" style={{ background: "var(--hub-surface-soft)" }}>
                      {settings.accessPin}
                    </span>
                    <button
                      type="button"
                      onClick={() => void copyAddr(settings.accessPin!)}
                      className="text-xs hover:underline"
                      style={{ color: "var(--hub-accent)" }}
                    >
                      复制口令
                    </button>
                  </div>
                )}
                {settings.directLoopback && (
                  <div className="mt-3 flex gap-2">
                    <input
                      value={newPin}
                      onChange={(e) => setNewPin(e.target.value)}
                      placeholder="输入新口令（4~32位）"
                      className="flex-1 rounded-xl border px-3 py-1.5 outline-none"
                      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                    />
                    <button
                      type="button"
                      onClick={() => void savePin()}
                      className="rounded-xl px-3.5 py-1.5 font-medium text-white"
                      style={{ background: "var(--hub-accent)" }}
                    >
                      修改口令
                    </button>
                  </div>
                )}
              </div>

              <div className="rounded-xl border p-3 text-[11px]" style={{ borderColor: "var(--hub-border-subtle)", background: "var(--hub-surface-soft)", color: "var(--hub-text-secondary)" }}>
                <strong>可选 HTTPS 增强：</strong>如需手机 Chrome 完整 HTTPS PWA 体验，可在电脑执行{" "}
                <code className="rounded bg-black/5 px-1 font-mono">tailscale serve --bg http://127.0.0.1:3220</code>，后端已自动防代理绕过，依然走 PIN 口令保护。
              </div>
            </div>
          )}

          {tab === "general" && (
            <div className="space-y-4">
              <div className="flex items-center justify-between rounded-xl border p-3.5" style={{ borderColor: "var(--hub-border)" }}>
                <div>
                  <div className="font-medium">界面主题</div>
                  <div className="text-[11px]" style={{ color: "var(--hub-text-muted)" }}>
                    默认极简暖白，可随时切暗夜护眼
                  </div>
                </div>
                <div className="inline-flex rounded-xl p-1" style={{ background: "var(--hub-surface-soft)" }}>
                  <button
                    type="button"
                    onClick={() => void saveTheme("light")}
                    className="inline-flex items-center gap-1 rounded-lg px-3 py-1.5 font-medium"
                    style={settings.theme === "light" ? { background: "var(--hub-surface)", boxShadow: "var(--hub-shadow-card)" } : { color: "var(--hub-text-muted)" }}
                  >
                    <Sun size={13} />
                    暖白
                  </button>
                  <button
                    type="button"
                    onClick={() => void saveTheme("dark")}
                    className="inline-flex items-center gap-1 rounded-lg px-3 py-1.5 font-medium"
                    style={settings.theme === "dark" ? { background: "var(--hub-surface)", boxShadow: "var(--hub-shadow-card)" } : { color: "var(--hub-text-muted)" }}
                  >
                    <Moon size={13} />
                    暗夜
                  </button>
                </div>
              </div>

              {settings.directLoopback && (
                <div className="rounded-xl border p-3.5" style={{ borderColor: "var(--hub-border)" }}>
                  <div className="mb-1.5 font-medium">新建话题默认工作目录</div>
                  <div className="flex gap-2">
                    <input
                      value={workDirDraft}
                      onChange={(e) => setWorkDirDraft(e.target.value)}
                      className="flex-1 rounded-xl border px-3 py-1.5 font-mono text-xs outline-none"
                      style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
                    />
                    <button
                      type="button"
                      onClick={() => void saveWorkDir()}
                      className="rounded-xl px-3.5 py-1.5 font-medium text-white"
                      style={{ background: "var(--hub-accent)" }}
                    >
                      保存
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
