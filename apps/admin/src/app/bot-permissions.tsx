"use client";

import { useEffect, useState } from "react";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000/api";
const API = API_URL.endsWith("/api") ? API_URL : `${API_URL.replace(/\/$/, "")}/api`;

type Permissions = {
  deleteCaptainViolations: boolean;
  deleteStickers: boolean;
  deleteAllExceptAdmins: boolean;
  autoAddCaptains: boolean;
  extraAdminPhones: string[];
};
type SwitchKey = Exclude<keyof Permissions, "extraAdminPhones">;

const ITEMS: Array<{ key: SwitchKey; label: string; hint: string }> = [
  { key: "deleteCaptainViolations", label: "حذف رسائل الكباتن المخالفة", hint: "رسائل من غير حساب، أو بدون سعر ونوع" },
  { key: "deleteStickers", label: "حذف الستيكرات", hint: "ستيكرات الكباتن تنحذف" },
  { key: "deleteAllExceptAdmins", label: "حذف كل الرسائل ما عدا الأدمن", hint: "أي رسالة من غير الأدمن تنحذف" },
  { key: "autoAddCaptains", label: "إضافة الكباتن للجروب تلقائياً", hint: "يضاف الكابتن للجروب عند إنشاء حسابه" }
];

async function call<T>(path: string, token: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...options.headers }
  });
  const data = (await response.json().catch(() => ({}))) as { error?: string } & T;
  if (!response.ok) throw new Error(data.error ?? `خطأ من الخادم (HTTP ${response.status}).`);
  return data;
}

/** Admin switches for what the bot does in the group. Each one is saved on change. */
export function BotPermissionsPanel({ token }: { token: string }) {
  const [permissions, setPermissions] = useState<Permissions | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void call<Permissions>("/admin/bot-permissions", token)
      .then(setPermissions)
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "تعذر تحميل الصلاحيات."));
  }, [token]);

  async function toggle(key: SwitchKey) {
    if (!permissions) return;
    setBusy(true);
    setError("");
    try {
      const updated = await call<Permissions>("/admin/bot-permissions", token, {
        method: "PUT",
        body: JSON.stringify({ [key]: !permissions[key] })
      });
      setPermissions(updated);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "تعذر حفظ الصلاحية.");
    } finally {
      setBusy(false);
    }
  }

  async function saveAdminPhones(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const phones = String(data.get("phones") ?? "").split(/[\s,،]+/).filter(Boolean);
    setBusy(true);
    setError("");
    try {
      const updated = await call<Permissions>("/admin/bot-permissions", token, {
        method: "PUT",
        body: JSON.stringify({ extraAdminPhones: phones })
      });
      setPermissions(updated);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "تعذر حفظ الأرقام.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <h2>صلاحيات البوت</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {!permissions && !error && <p className="muted">جارٍ التحميل...</p>}
      {permissions && ITEMS.map((item) => (
        <label key={item.key} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "10px 0", borderBottom: "1px solid var(--line)" }}>
          <span>
            <b>{item.label}</b>
            <br /><span className="muted">{item.hint}</span>
          </span>
          <input type="checkbox" checked={permissions[item.key]} disabled={busy} onChange={() => void toggle(item.key)} />
        </label>
      ))}
      {permissions && (
        <form onSubmit={(event) => void saveAdminPhones(event)} style={{ marginTop: 16 }}>
          <label>
            <b>أرقام تعامل كأدمن</b>
            <br /><span className="muted">رسائلها ما بتنحذف، وما بتطبق عليها قواعد الكباتن. افصل الأرقام بفاصلة أو سطر جديد.</span>
            <textarea name="phones" dir="ltr" rows={4} defaultValue={permissions.extraAdminPhones.join("\n")} placeholder="0790000000" />
          </label>
          <button className="button primary" disabled={busy}>حفظ الأرقام</button>
        </form>
      )}
    </section>
  );
}
