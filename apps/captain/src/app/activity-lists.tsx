"use client";

import { useCallback, useEffect, useState } from "react";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000/api";
const API = API_URL.endsWith("/api") ? API_URL : `${API_URL.replace(/\/$/, "")}/api`;

type Party = { name: string | null; phone: string | null };
type Dispute = { id: string; status: string; reason: string; adminNote: string | null; createdAt: string };
type Job = {
  jobId: string;
  role: "produced" | "consumed" | "both";
  orderText: string | null;
  replyText: string | null;
  orderAt: string;
  replyAt: string | null;
  chargedAt: string;
  producer: Party;
  consumer: Party;
  dispute: Dispute | null;
};

function partyLabel(party: Party): string {
  return party.name ?? party.phone ?? "غير معروف";
}

function when(value: string | null): string {
  if (!value) return "—";
  return new Date(value).toLocaleString("ar-JO", { timeZone: "Asia/Amman", dateStyle: "short", timeStyle: "short" });
}

async function call<T>(path: string, token: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...options.headers }
  });
  const data = (await response.json().catch(() => ({}))) as { error?: string } & T;
  if (!response.ok) throw new Error(data.error ?? `خطأ من الخادم (HTTP ${response.status}).`);
  return data;
}

/** Two lists for this week: what the captain produced (posted orders others took) and what they consumed (orders they took). */
export function ProductionAndConsumption({ token }: { token: string }) {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [error, setError] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [view, setView] = useState<"produced" | "consumed" | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const data = await call<{ jobs: Job[] }>("/captain/statement?week=0", token);
    setJobs(data.jobs);
  }, [token]);

  useEffect(() => {
    void load().catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "تعذر تحميل الحركات."));
  }, [load]);

  async function object(jobId: string) {
    setBusy(true);
    setError("");
    try {
      await call("/captain/disputes", token, { method: "POST", body: JSON.stringify({ jobId, reason }) });
      setOpenId(null);
      setReason("");
      await load();
    } catch (reasonError) {
      setError(reasonError instanceof Error ? reasonError.message : "تعذر تقديم الاعتراض.");
    } finally {
      setBusy(false);
    }
  }

  const produced = jobs.filter((job) => job.role === "produced" || job.role === "both");
  const consumed = jobs.filter((job) => job.role === "consumed" || job.role === "both");

  return (
    <section id="stats" className="ledger-section" aria-label="الإنتاج والاستهلاك">
      {error && <p className="error" role="alert">{error}</p>}
      <div className="ledger-list" style={{ display: "grid", gap: 10 }}>
        <button type="button" className="topup-button" aria-expanded={view === "produced"} onClick={() => setView(view === "produced" ? null : "produced")}>
          الإنتاج ({produced.length}) {view === "produced" ? "▲" : "▼"}
        </button>
      </div>
      {view === "produced" && <div className="ledger-list">
        {produced.length === 0 && <div className="empty-state">لا يوجد إنتاج هذا الأسبوع.</div>}
        {produced.map((job) => (
          <article key={`p-${job.jobId}`} className="ledger-row">
            <div className="ledger-description">
              <strong>{job.orderText ?? "طلب بدون نص"}</strong>
              <span>أخذه: {partyLabel(job.consumer)} · {when(job.replyAt ?? job.chargedAt)}</span>
            </div>
          </article>
        ))}
      </div>}
      <div className="ledger-list" style={{ display: "grid", gap: 10, marginTop: 12 }}>
        <button type="button" className="topup-button" aria-expanded={view === "consumed"} onClick={() => setView(view === "consumed" ? null : "consumed")}>
          الاستهلاك ({consumed.length}) {view === "consumed" ? "▲" : "▼"}
        </button>
      </div>
      {view === "consumed" && <div className="ledger-list">
        {consumed.length === 0 && <div className="empty-state">لا يوجد استهلاك هذا الأسبوع.</div>}
        {consumed.map((job) => (
          <article key={`c-${job.jobId}`} className="ledger-row" style={{ flexDirection: "column", alignItems: "stretch" }}>
            <div className="ledger-description">
              <strong>{job.orderText ?? "طلب بدون نص"}</strong>
              <span>منزله: {partyLabel(job.producer)} · {when(job.replyAt ?? job.chargedAt)}</span>
              {job.replyText && <span>ردّك: {job.replyText}</span>}
            </div>
            {job.dispute ? (
              <span className="muted">اعتراض: {job.dispute.status === "PENDING" ? "قيد المراجعة" : job.dispute.status === "ACCEPTED" ? "مقبول" : "مرفوض"}</span>
            ) : openId === job.jobId ? (
              <div style={{ display: "grid", gap: 8 }}>
                <textarea value={reason} onChange={(event) => setReason(event.target.value)} rows={2} placeholder="اكتب سبب الاعتراض" maxLength={500} />
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" className="primary-button" disabled={busy || reason.trim().length < 3} onClick={() => void object(job.jobId)}>إرسال الاعتراض</button>
                  <button type="button" className="logout-button" onClick={() => { setOpenId(null); setReason(""); }}>إلغاء</button>
                </div>
              </div>
            ) : (
              <button type="button" className="logout-button" onClick={() => { setOpenId(job.jobId); setReason(""); }}>اعتراض</button>
            )}
          </article>
        ))}
      </div>}
    </section>
  );
}
