"use client";

import { useCallback, useEffect, useState } from "react";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000/api";
const API = API_URL.endsWith("/api") ? API_URL : `${API_URL.replace(/\/$/, "")}/api`;

type WithdrawalItem = { id: string; amountFils: number; payoutAccount: string; createdAt: string; captain: { fullName: string | null; phone: string | null; balanceFils: number } };
type PendingTopUp = { id: string; captainName: string; captainPhone: string; amountJod: number; hasReceipt: boolean; status: string; createdAt: string };

async function call<T>(path: string, token: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...options.headers }
  });
  const body = await response.text();
  let data: { error?: string } & Record<string, unknown> = {};
  try {
    data = body ? JSON.parse(body) : {};
  } catch {
    throw new Error(`خطأ من الخادم (HTTP ${response.status}).`);
  }
  if (!response.ok) throw new Error(data.error ?? `خطأ من الخادم (HTTP ${response.status}).`);
  return data as T;
}

/** What the accountant sees after signing in: top-up requests, adding a captain, and manual commission. */
export function AccountantView({ token, onLogout }: { token: string; onLogout: () => void }) {
  const [balanceJod, setBalanceJod] = useState<number | null>(null);
  const [topUps, setTopUps] = useState<PendingTopUp[]>([]);
  const [withdrawals, setWithdrawals] = useState<WithdrawalItem[]>([]);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [access, pending] = await Promise.all([
      call<{ balanceJod: number }>("/admin/accountant", token),
      call<PendingTopUp[]>("/admin/topups", token)
    ]);
    setBalanceJod(access.balanceJod);
    setWithdrawals(await call<WithdrawalItem[]>("/admin/withdrawals", token));
    setTopUps(pending.filter((request) => request.status === "PENDING"));
  }, [token]);

  useEffect(() => {
    void load().catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "تعذر تحميل البيانات."));
    const interval = window.setInterval(() => {
      void load().catch(() => undefined);
    }, 30000);
    return () => window.clearInterval(interval);
  }, [load]);

  async function decide(id: string, approve: boolean) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await call(`/admin/topups/${id}/${approve ? "approve" : "reject"}`, token, { method: "POST" });
      setMessage(approve ? "تم اعتماد الشحن." : "تم رفض الطلب.");
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "تعذر تنفيذ الإجراء.");
    } finally {
      setBusy(false);
    }
  }

  async function decideWithdrawal(id: string, approve: boolean) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await call(`/admin/withdrawals/${id}/${approve ? "approve" : "reject"}`, token, { method: "POST" });
      setMessage(approve ? "تم اعتماد السحب." : "تم رفض طلب السحب.");
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "تعذر تنفيذ الإجراء.");
    } finally {
      setBusy(false);
    }
  }

  async function openReceipt(id: string) {
    const response = await fetch(`${API}/admin/topups/${id}/receipt`, { headers: { authorization: `Bearer ${token}` } });
    if (!response.ok) {
      setError("تعذر فتح الوصل.");
      return;
    }
    const url = URL.createObjectURL(await response.blob());
    window.open(url, "_blank", "noopener");
  }

  async function adjustCaptain(event: React.FormEvent<HTMLFormElement>, action: "credit" | "debit") {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await call<{ balanceJod: number }>("/admin/captains/adjust", token, {
        method: "POST",
        body: JSON.stringify({ phone: data.get("phone"), amount: data.get("amount"), action })
      });
      setMessage(`${action === "credit" ? "تم شحن" : "تم سحب"} الرصيد. الرصيد الآن ${result.balanceJod.toFixed(3)} د.أ.`);
      form.reset();
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "تعذر تنفيذ العملية.");
    } finally {
      setBusy(false);
    }
  }

  async function addCaptain(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const captain = await call<{ fullName: string; phone: string }>("/admin/captains", token, {
        method: "POST",
        body: JSON.stringify({ fullName: data.get("fullName"), phone: data.get("phone") })
      });
      setMessage(`تمت إضافة الكابتن ${captain.fullName}.`);
      form.reset();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "تعذر إضافة الكابتن.");
    } finally {
      setBusy(false);
    }
  }

  async function addCommission(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await call("/admin/commission-transfer", token, {
        method: "POST",
        body: JSON.stringify({
          consumerPhone: data.get("consumerPhone"),
          productPhone: data.get("productPhone"),
          amount: data.get("amount"),
          requestId: crypto.randomUUID()
        })
      });
      setMessage("تمت إضافة العمولة.");
      form.reset();
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "تعذر إضافة العمولة.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="admin-shell">
      <header className="admin-topbar">
        <a className="brand" href="#"><span><b>الهرم</b></span></a>
        <div className="admin-label"><span className="live-dot" /> قسم المحاسبة</div>
        <button className="button ghost" onClick={onLogout}>خروج</button>
      </header>
      <div className="admin-main" style={{ display: "block" }}>
        <section className="metric-grid">
          <div className="panel"><p className="muted">رصيد المحاسب</p><h2>{balanceJod === null ? "..." : `${balanceJod.toFixed(3)} د.أ`}</h2></div>
        </section>
        {message && <p className="notice" role="status">{message}</p>}
        {error && <p className="error" role="alert">{error}</p>}

        <section className="panel">
          <h2>طلبات الشحن</h2>
          {topUps.length === 0 && <p className="muted">لا توجد طلبات شحن معلقة.</p>}
          {topUps.map((request) => (
            <article key={request.id} className="activity-row" style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
              <div style={{ flex: 1 }}>
                <b>{request.captainName}</b> <span className="muted">{request.captainPhone}</span>
                <div>{request.amountJod.toFixed(3)} د.أ</div>
              </div>
              {request.hasReceipt && <button className="button small ghost" onClick={() => void openReceipt(request.id)}>عرض الوصل</button>}
              <button className="button small primary" disabled={busy} onClick={() => void decide(request.id, true)}>اعتماد</button>
              <button className="button small ghost" disabled={busy} onClick={() => void decide(request.id, false)}>رفض</button>
            </article>
          ))}
        </section>

        <section className="panel">
          <h2>شحن وسحب رصيد كابتن</h2>
          <form onSubmit={(event) => void adjustCaptain(event, "credit")}>
            <label>رقم هاتف الكابتن<input name="phone" required minLength={8} maxLength={24} /></label>
            <label>المبلغ (د.أ)<input name="amount" required inputMode="decimal" /></label>
            <button className="button primary" disabled={busy}>شحن الرصيد</button>
          </form>
          <form onSubmit={(event) => void adjustCaptain(event, "debit")} style={{ marginTop: 14 }}>
            <label>رقم هاتف الكابتن<input name="phone" required minLength={8} maxLength={24} /></label>
            <label>المبلغ (د.أ)<input name="amount" required inputMode="decimal" /></label>
            <button className="button ghost" disabled={busy}>سحب من الرصيد</button>
          </form>
        </section>

        <section className="panel">
          <h2>طلبات السحب المعلقة</h2>
          {withdrawals.length === 0 && <p className="muted">لا توجد طلبات سحب معلقة.</p>}
          {withdrawals.map((item) => (
            <article key={item.id} className="activity-row" style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
              <div style={{ flex: 1 }}>
                <b>{item.captain.fullName ?? "كابتن"}</b> <span className="muted" dir="ltr">{item.captain.phone}</span>
                <div>{(item.amountFils / 1000).toFixed(3)} د.أ · الحساب: <span dir="ltr">{item.payoutAccount}</span></div>
                <div className="muted">طلب بتاريخ {new Date(item.createdAt).toLocaleString("ar-JO", { timeZone: "Asia/Amman" })}</div>
              </div>
              <button className="button small primary" disabled={busy} onClick={() => void decideWithdrawal(item.id, true)}>اعتماد</button>
              <button className="button small ghost" disabled={busy} onClick={() => void decideWithdrawal(item.id, false)}>رفض</button>
            </article>
          ))}
        </section>

        <section className="panel">
          <h2>إضافة كابتن</h2>
          <form onSubmit={addCaptain}>
            <label>الاسم الكامل<input name="fullName" required minLength={3} maxLength={100} /></label>
            <label>رقم الهاتف<input name="phone" required minLength={8} maxLength={24} /></label>
            <button className="button primary" disabled={busy}>إضافة</button>
          </form>
        </section>

        <section className="panel">
          <h2>إضافة عمولة</h2>
          <form onSubmit={addCommission}>
            <label>هاتف المستهلك<input name="consumerPhone" required minLength={8} maxLength={24} /></label>
            <label>هاتف المنتج<input name="productPhone" required minLength={8} maxLength={24} /></label>
            <label>المبلغ (د.أ)<input name="amount" required inputMode="decimal" /></label>
            <button className="button primary" disabled={busy}>إضافة العمولة</button>
          </form>
        </section>
      </div>
    </main>
  );
}

/** Admin-only panel: gives the accountant a balance and sets the accountant's own password. */
export function AccountantSettings({ token }: { token: string }) {
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function addBalance(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await call<{ balanceJod: number }>("/admin/accountant/balance", token, {
        method: "POST",
        body: JSON.stringify({ amount: data.get("amount") })
      });
      setMessage(`رصيد المحاسب الآن ${result.balanceJod.toFixed(3)} د.أ.`);
      form.reset();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "تعذر إضافة الرصيد.");
    } finally {
      setBusy(false);
    }
  }

  async function setPassword(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await call("/admin/accountant/password", token, {
        method: "PUT",
        body: JSON.stringify({ password: data.get("password") })
      });
      setMessage("تم تغيير كلمة سر المحاسب.");
      form.reset();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "تعذر تغيير كلمة السر.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <h2>حساب المحاسب</h2>
      {message && <p className="notice" role="status">{message}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <form onSubmit={addBalance}>
        <label>إضافة رصيد للمحاسب (د.أ)<input name="amount" required inputMode="decimal" /></label>
        <button className="button primary" disabled={busy}>إضافة الرصيد</button>
      </form>
      <form onSubmit={setPassword} style={{ marginTop: 16 }}>
        <label>كلمة سر المحاسب (6 أحرف على الأقل)<input name="password" type="password" required minLength={6} autoComplete="new-password" /></label>
        <button className="button primary" disabled={busy}>حفظ كلمة السر</button>
      </form>
    </section>
  );
}
