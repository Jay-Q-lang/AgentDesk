import { useState, type FormEvent } from "react";
import { Lock, ShieldCheck } from "lucide-react";
import { api } from "../api/client";

export function AuthGate({ onSuccess }: { onSuccess: () => Promise<void> }) {
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!pin.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.login(pin.trim());
      await onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : "口令验证失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="flex h-full w-full items-center justify-center p-4"
      style={{ background: "var(--hub-bg)" }}
    >
      <form
        onSubmit={(e) => void submit(e)}
        className="w-full max-w-sm rounded-2xl p-6"
        style={{ background: "var(--hub-surface)", boxShadow: "var(--hub-shadow-popover)" }}
      >
        <div className="mb-4 flex items-center gap-3">
          <img src="/brands/hub-icon.svg" alt="" className="h-10 w-10 rounded-xl" />
          <div>
            <h1 className="text-base font-semibold">AgentDesk · 安全验证</h1>
            <p className="text-xs" style={{ color: "var(--hub-text-muted)" }}>
              Tailscale / 局域网远程访问保护
            </p>
          </div>
        </div>

        <label className="mb-1.5 block text-xs font-medium" style={{ color: "var(--hub-text-secondary)" }}>
          请输入访问口令 (PIN)
        </label>
        <div
          className="flex items-center gap-2 rounded-xl border px-3 py-2.5"
          style={{ borderColor: "var(--hub-border)", background: "var(--hub-surface-soft)" }}
        >
          <Lock size={15} style={{ color: "var(--hub-text-muted)" }} />
          <input
            autoFocus
            type="password"
            inputMode="numeric"
            value={pin}
            onChange={(e) => setPin(e.target.value)}
            placeholder="在电脑端设置页可查看口令"
            className="w-full bg-transparent text-sm outline-none"
          />
        </div>

        {error && (
          <p className="mt-2 text-xs" style={{ color: "var(--hub-danger)" }}>
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={busy || !pin.trim()}
          className="mt-4 flex w-full items-center justify-center gap-1.5 rounded-xl py-2.5 text-sm font-medium text-white transition-opacity disabled:opacity-45"
          style={{ background: "var(--hub-accent)" }}
        >
          <ShieldCheck size={16} />
          {busy ? "验证中..." : "解锁进入"}
        </button>
      </form>
    </div>
  );
}
