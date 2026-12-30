import { JobCategory, LedgerType, Prisma } from "@prisma/client";
import { prisma } from "./db";
import { calculateCommissionFils } from "./pricing";
import { jobItemsFromText, jobPriceDinars, type JobItem } from "./whatsapp";

const RUN_ID = "2026-12-13-split-order-and-rider-price-once";
/** Re-reads riders too, so every post follows one commission per full five dinars (5–9 like 5, 10–14 like 10). */
const ALL_JOBS_RUN_ID = "2026-12-16-every-job-one-commission-per-five-once";
/** Orders whose prices the admin set by hand are never re-read. */
const MANUAL_SPLIT_JOB_IDS = new Set(["cmxhkm89102vom02s8g2xto4k"]);

type Fix = {
  jobId: string;
  status: string;
  text: string;
  oldCommissionJod: number;
  newCommissionJod: number;
  captainPhone: string | null;
  ownerPhone: string | null;
  applied: boolean;
  skippedReason?: string;
};

/**
 * Every recorded post that is an order (any form of اوردر) is re-read with the current rule: 1 دينار commission per
 * full five dinars of the order. Where that is more than what was recorded, the order is corrected and, when it was
 * already charged once, the captain pays the difference (even below zero) and the order owner receives it.
 * Orders that were charged, refunded and charged again are only reported. Runs once; ?apply=1 writes.
 */
export async function repairOrderCommissions(apply: boolean, allJobs = false, since?: Date) {
  // A run limited to a start date can be repeated: an order already at the right commission is left alone.
  const runId = since ? `reprice-since-${since.toISOString()}-${Date.now()}` : allJobs ? ALL_JOBS_RUN_ID : RUN_ID;
  if (since) allJobs = true;
  if (apply && await prisma.maintenanceRun.findUnique({ where: { id: runId } })) return { alreadyDone: true as const };
  const settings = await prisma.appSettings.findUniqueOrThrow({ where: { id: "default" } });
  const jobs = await prisma.whatsAppJob.findMany({
    where: { sourceText: { not: null }, ...(since ? { createdAt: { gte: since } } : {}) },
    select: {
      id: true, status: true, sourceText: true, sourceSenderPhone: true, commissionFils: true,
      riderCommissionFils: true, orderCommissionFils: true,
      replies: { select: { id: true, status: true, captainId: true, senderPhone: true } }
    }
  });

  const planned: Array<{ fix: Fix; data: ReturnType<typeof splitFor>; job: typeof jobs[number] }> = [];
  for (const job of jobs) {
    if (MANUAL_SPLIT_JOB_IDS.has(job.id)) continue;
    const text = job.sourceText ?? "";
    const items = jobItemsFromText(text);
    if (!allJobs && !items.some((item) => item.category === JobCategory.ORDER) && job.orderCommissionFils === 0) continue;
    if (!items.length) continue;
    const data = splitFor(items, settings.riderCommissionPerFiveFils, settings.orderCommissionPerFiveFils);
    if (data.commissionFils === job.commissionFils) continue;
    const charged = job.replies.filter((reply) => reply.status === "CHARGED");
    const canceled = job.replies.filter((reply) => reply.status === "CANCELED");
    const fix: Fix = {
      jobId: job.id,
      status: job.status,
      text: text.slice(0, 120),
      oldCommissionJod: job.commissionFils / 1000,
      newCommissionJod: data.commissionFils / 1000,
      captainPhone: charged[0]?.senderPhone ?? null,
      ownerPhone: job.sourceSenderPhone,
      applied: false
    };
    if (canceled.length || (job.status === "CHARGED" && charged.length !== 1) || (job.status !== "CHARGED" && charged.length)) {
      fix.skippedReason = "الطلب انخصم وانعكس أكثر من مرة؛ بدها مراجعة يدوية.";
    }
    planned.push({ fix, data, job });
  }

  if (apply) {
    await prisma.$transaction(async (tx) => {
      await tx.maintenanceRun.create({ data: { id: runId } });
      for (const item of planned) {
        if (item.fix.skippedReason) continue;
        await applyFix(tx, item.job, item.data);
        item.fix.applied = true;
      }
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 300_000, maxWait: 10_000 });
  }

  const fixes = planned.map((item) => item.fix);
  const chargedFixes = fixes.filter((fix) => fix.status === "CHARGED" && !fix.skippedReason);
  return {
    alreadyDone: false as const,
    applied: apply,
    ordersCorrected: fixes.filter((fix) => !fix.skippedReason).length,
    chargedOrdersCorrected: chargedFixes.length,
    netChangeJod: chargedFixes.reduce((sum, fix) => sum + fix.newCommissionJod - fix.oldCommissionJod, 0),
    skipped: fixes.filter((fix) => fix.skippedReason).length,
    fixes
  };
}

/**
 * Sets one order's rider and order prices by hand (for example "ارسال و اوردر 30" that is a 25 airport ride and a
 * 5 order) and, when it was charged once, moves the commission difference between the captain and the owner.
 */
export async function setJobSplit(jobId: string, riderPriceDinars: number, orderPriceDinars: number) {
  return prisma.$transaction(async (tx) => {
    const settings = await tx.appSettings.findUniqueOrThrow({ where: { id: "default" } });
    const job = await tx.whatsAppJob.findUniqueOrThrow({
      where: { id: jobId },
      select: { id: true, status: true, commissionFils: true, replies: { select: { status: true, captainId: true } } }
    });
    if (job.replies.some((reply) => reply.status === "CANCELED") ||
      job.replies.filter((reply) => reply.status === "CHARGED").length !== (job.status === "CHARGED" ? 1 : 0)) {
      throw new Error("الطلب انخصم وانعكس أكثر من مرة؛ بدها مراجعة يدوية.");
    }
    const items: JobItem[] = [];
    if (riderPriceDinars > 0) items.push({ priceDinars: riderPriceDinars, category: JobCategory.RIDER, line: 0 });
    if (orderPriceDinars > 0) items.push({ priceDinars: orderPriceDinars, category: JobCategory.ORDER, line: 1 });
    if (!items.length) throw new Error("أدخل سعر الراكب أو الأوردر.");
    const data = splitFor(items, settings.riderCommissionPerFiveFils, settings.orderCommissionPerFiveFils);
    await applyFix(tx, job, data);
    return { jobId, oldCommissionJod: job.commissionFils / 1000, newCommissionJod: data.commissionFils / 1000 };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 60_000, maxWait: 10_000 });
}

function splitFor(items: JobItem[], riderPerFive: number, orderPerFive: number) {
  const riders = items.filter((item) => item.category === JobCategory.RIDER).map((item) => item.priceDinars);
  const orders = items.filter((item) => item.category === JobCategory.ORDER).map((item) => item.priceDinars);
  const riderPriceDinars = riders.reduce((sum, price) => sum + price, 0);
  const orderPriceDinars = orders.reduce((sum, price) => sum + price, 0);
  const riderCommissionFils = calculateCommissionFils(riders, riderPerFive);
  const orderCommissionFils = calculateCommissionFils(orders, orderPerFive);
  return {
    priceDinars: jobPriceDinars(items),
    riderPriceDinars,
    orderPriceDinars,
    category: riderPriceDinars > 0 && orderPriceDinars > 0 ? JobCategory.MIXED : orderPriceDinars > 0 ? JobCategory.ORDER : JobCategory.RIDER,
    riderCommissionFils,
    orderCommissionFils,
    commissionFils: riderCommissionFils + orderCommissionFils
  };
}

async function applyFix(
  tx: Prisma.TransactionClient,
  job: { id: string; status: string; commissionFils: number; replies: Array<{ status: string; captainId: string | null }> },
  data: ReturnType<typeof splitFor>
) {
  await tx.whatsAppJob.update({ where: { id: job.id }, data });
  if (job.status !== "CHARGED") return;
  const captainId = job.replies.find((reply) => reply.status === "CHARGED")?.captainId;
  const oldEntries = await tx.ledgerEntry.findMany({
    where: { reference: job.id, type: { in: [LedgerType.RIDER_COMMISSION, LedgerType.ORDER_COMMISSION] } },
    orderBy: { createdAt: "asc" }
  });
  const captainEntry = oldEntries.find((entry) => entry.amountFils < 0 && entry.captainId === captainId);
  const ownerEntry = oldEntries.find((entry) => entry.amountFils > 0);
  if (!captainId || !captainEntry || !ownerEntry) throw new Error(`Order ${job.id} has no commission entries to correct.`);
  const ownerId = ownerEntry.captainId;
  const diff = data.commissionFils - job.commissionFils;
  const captain = await tx.captain.update({ where: { id: captainId }, data: { balanceFils: { decrement: diff } } });
  const owner = await tx.captain.update({ where: { id: ownerId }, data: { balanceFils: { increment: diff } } });

  // The order's commission entries are rewritten with the corrected split, keeping their original time and keys,
  // so the commission audit and the statements see one charge of the right amount.
  await tx.ledgerEntry.deleteMany({ where: { id: { in: oldEntries.map((entry) => entry.id) } } });
  const description = describe(data.riderPriceDinars, data.orderPriceDinars);
  const components = [
    { type: LedgerType.RIDER_COMMISSION, amountFils: data.riderCommissionFils, key: "rider" },
    { type: LedgerType.ORDER_COMMISSION, amountFils: data.orderCommissionFils, key: "order" }
  ].filter((component) => component.amountFils > 0);
  await tx.ledgerEntry.createMany({
    data: components.flatMap((component) => [
      {
        captainId,
        type: component.type,
        amountFils: -component.amountFils,
        balanceAfterFils: captain.balanceFils,
        description: `${description} (تصحيح عمولة الأوردر)`,
        reference: job.id,
        idempotencyKey: `job:${job.id}:${component.key}`,
        createdAt: captainEntry.createdAt
      },
      {
        captainId: ownerId,
        type: component.type,
        amountFils: component.amountFils,
        balanceAfterFils: owner.balanceFils,
        description: `عمولة مستلمة: ${description} (تصحيح عمولة الأوردر)`,
        reference: job.id,
        idempotencyKey: `job:${job.id}:${component.type.toLowerCase()}:owner`,
        createdAt: ownerEntry.createdAt
      }
    ])
  });
}

function describe(riderPriceDinars: number, orderPriceDinars: number): string {
  const parts: string[] = [];
  if (orderPriceDinars > 0) parts.push(`أوردر ${orderPriceDinars} د.أ`);
  if (riderPriceDinars > 0) parts.push(`راكب ${riderPriceDinars} د.أ`);
  return `عمولة ${parts.join(" + ")}`;
}
