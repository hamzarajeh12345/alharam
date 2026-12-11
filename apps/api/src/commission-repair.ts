import { LedgerType, Prisma } from "@prisma/client";
import { chargeApprovedUnchargedReplies } from "./accounting";
import { auditCommissionLedger } from "./commission-audit";
import { prisma } from "./db";
import { phoneFromChatId } from "./money";
import { isCancellationReaction, isLikeReaction } from "./reactions";
import { backfillReplyApprovalsFromHistory, isConfirmation } from "./whatsapp";
import { resolveGroupSenderPhone } from "./whatsapp-client";

const LIKE_BACKLOG_RUN_ID = "2026-10-25-charge-uncharged-likes";
const ADMIN_OVERDRAFT_RUN_ID = "2026-12-01-owner-liked-negative-balance-repair-once";
/**
 * One audit that brings back owner likes the system dropped for a low balance and charges every owner-liked
 * commission never recorded, even below zero. Afterwards the normal balance rules apply again.
 */
const DROPPED_LIKES_RUN_ID = "2026-12-01-restore-low-balance-likes-once";

export async function runCommissionAudit(db: Prisma.TransactionClient | typeof prisma) {
  const jobs = await db.whatsAppJob.findMany({
    select: {
      id: true,
      status: true,
      sourceSenderPhone: true,
      commissionFils: true,
      riderCommissionFils: true,
      orderCommissionFils: true,
      replies: { select: { captainId: true, status: true } }
    }
  });
  const ownerPhones = [...new Set(jobs
    .map((job) => job.sourceSenderPhone)
    .filter((phone): phone is string => phone !== null))];
  const [captains, entries] = await Promise.all([
    db.captain.findMany({
      where: { phone: { in: ownerPhones } },
      select: { id: true, phone: true }
    }),
    db.ledgerEntry.findMany({
      where: {
        reference: { not: null },
        type: { in: [LedgerType.ORDER_COMMISSION, LedgerType.RIDER_COMMISSION, LedgerType.ADJUSTMENT] }
      },
      select: { reference: true, captainId: true, type: true, amountFils: true }
    })
  ]);
  const issues = auditCommissionLedger(
    jobs,
    captains,
    // Commission transfers and withdrawals carry their own references and belong to no order.
    entries.filter((entry) => !entry.reference?.startsWith("commission-transfer:") && !entry.reference?.startsWith("withdrawal:"))
  );
  const inconsistentJobIds = new Set(issues.filter((issue) => issue.status !== "UNKNOWN").map((issue) => issue.jobId));
  return {
    checkedJobs: jobs.length,
    consistentJobs: jobs.length - inconsistentJobIds.size,
    issueCount: issues.length,
    repairableJobs: issues.filter((issue) => issue.repairable).length,
    issues
  };
}

/** Thursday 2026-12-10 00:00 in Amman (UTC+3). */
const THURSDAY_MIDNIGHT = new Date("2026-12-09T21:00:00.000Z");
const THURSDAY_CHARGE_RUN_ID = "2026-12-10-charge-liked-since-thursday-midnight-once";

/**
 * One time only: brings back owner likes given since Thursday midnight that were dropped for a low balance, and
 * charges every liked order since then that was never charged, even below zero. Charged orders are never touched.
 */
export async function chargeLikedSinceThursdayOnce(runId = THURSDAY_CHARGE_RUN_ID) {
  if (await prisma.maintenanceRun.findUnique({ where: { id: runId } })) {
    return { alreadyDone: true as const };
  }
  const history = await backfillReplyApprovalsFromHistory(5000, THURSDAY_MIDNIGHT);
  const result = await prisma.$transaction(async (tx) => {
    // Claimed inside the transaction so this below-zero charge happens exactly once.
    await tx.maintenanceRun.create({ data: { id: runId } });
    return chargeApprovedUnchargedReplies(tx, true, THURSDAY_MIDNIGHT);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 120_000, maxWait: 10_000 });
  return { alreadyDone: false as const, history, charged: result.charged, skipped: result.skipped };
}

const DROPPED_SINCE_THURSDAY_RUN_ID = "2026-12-10-charge-dropped-likes-since-thursday-once";

/**
 * One time only: owner likes since Thursday midnight that the system took back for a low balance (status REJECTED
 * with likeRemovedAt) are restored and charged, even below zero, as long as nobody else was charged for the order.
 */
export async function chargeDroppedLikesSinceThursdayOnce() {
  return prisma.$transaction(async (tx) => {
    if (await tx.maintenanceRun.findUnique({ where: { id: DROPPED_SINCE_THURSDAY_RUN_ID } })) return { alreadyDone: true as const };
    await tx.maintenanceRun.create({ data: { id: DROPPED_SINCE_THURSDAY_RUN_ID } });
    const dropped = await tx.whatsAppReply.findMany({
      where: {
        status: "REJECTED",
        approvedAt: null,
        likeRemovedAt: { gte: THURSDAY_MIDNIGHT },
        job: { status: "PENDING", createdAt: { gte: THURSDAY_MIDNIGHT } }
      },
      include: { job: { select: { sourceSenderPhone: true } } }
    });
    for (const reply of dropped) {
      await tx.whatsAppReply.update({
        where: { id: reply.id },
        data: { approvedAt: reply.likeRemovedAt, approvedByPhone: reply.job.sourceSenderPhone }
      });
    }
    const result = await chargeApprovedUnchargedReplies(tx, true, THURSDAY_MIDNIGHT);
    return { alreadyDone: false as const, restored: dropped.length, charged: result.charged, skipped: result.skipped };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 120_000, maxWait: 10_000 });
}

const TAM_LIKE_RUN_ID = "2026-12-10-charge-tam-with-owner-like-since-thursday-once";

/**
 * Reads every stored group message since Thursday midnight and finds each "تم" reply whose order owner's latest
 * reaction on it is 👍 (no later ❌), on an order nobody was charged for yet. A dry run only lists them; apply charges
 * them once, even below zero. A "تم" without the owner's like is never charged.
 */
export async function chargeTamWithOwnerLikeSinceThursday(apply: boolean) {
  const since = Math.floor(THURSDAY_MIDNIGHT.getTime() / 1000);
  const messages = await prisma.whatsAppMessage.findMany({ where: { timestamp: { gte: since } }, orderBy: { timestamp: "asc" } });
  const records = new Map<string, Record<string, any>>(messages.map((row) => [row.id, row.record as Record<string, any>]));
  const toPhone = async (id: string | undefined) => id ? phoneFromChatId(id) ?? await resolveGroupSenderPhone(id) : null;

  // The latest reaction of each person on each message.
  const latest = new Map<string, { actor: string; target: string; reaction: string; timestamp: number }>();
  for (const row of messages) {
    const record = records.get(row.id)!;
    if (record.typeMessage !== "reactionMessage" || record.fromMe === true) continue;
    const target = record.reactionMessageData?.stanzaId as string | undefined;
    const actor = await toPhone(record.senderId);
    if (!target || !actor) continue;
    latest.set(`${actor}|${target}`, { actor, target, reaction: String(record.reactionMessageData?.text ?? "").replace(/️/g, "").trim(), timestamp: row.timestamp });
  }
  const cancelled = new Map<string, number>();
  for (const entry of latest.values()) {
    if (isCancellationReaction(entry.reaction)) cancelled.set(entry.target, Math.max(cancelled.get(entry.target) ?? 0, entry.timestamp));
  }

  const found: Array<{ replyMessageId: string; captainPhone: string; ownerPhone: string; jobId: string; priceDinars: number; commissionFils: number; likedAt: Date; status: string }> = [];
  for (const like of latest.values()) {
    if (!isLikeReaction(like.reaction)) continue;
    if ((cancelled.get(like.target) ?? 0) >= like.timestamp) continue;
    const reply = records.get(like.target) ?? null;
    const quotedId = reply?.quotedMessage?.stanzaId as string | undefined;
    const text = String(reply?.textMessage ?? "");
    if (!reply || !quotedId || !(isConfirmation(text) || /^\s*(?:تم|tm)/iu.test(text))) continue;
    const job = await prisma.whatsAppJob.findFirst({ where: { sourceMessageId: quotedId } });
    if (!job?.sourceSenderPhone || phoneFromChatId(job.sourceSenderPhone) !== like.actor && job.sourceSenderPhone !== like.actor) continue;
    const captainPhone = await toPhone(reply.senderId);
    if (!captainPhone) continue;
    const stored = await prisma.whatsAppReply.findUnique({ where: { messageId: like.target }, select: { status: true } });
    const status = stored?.status === "CHARGED" ? "already-charged" : job.status !== "PENDING" ? `order-${job.status}` : "to-charge";
    found.push({ replyMessageId: like.target, captainPhone, ownerPhone: like.actor, jobId: job.id, priceDinars: job.priceDinars, commissionFils: job.commissionFils, likedAt: new Date(like.timestamp * 1000), status });
  }
  const toCharge = found.filter((row) => row.status === "to-charge");
  if (!apply) return { applied: false as const, found };

  return prisma.$transaction(async (tx) => {
    if (await tx.maintenanceRun.findUnique({ where: { id: TAM_LIKE_RUN_ID } })) return { applied: false as const, alreadyDone: true, found };
    await tx.maintenanceRun.create({ data: { id: TAM_LIKE_RUN_ID } });
    for (const row of toCharge) {
      const captain = await tx.captain.findUnique({ where: { phone: row.captainPhone }, select: { id: true } });
      await tx.whatsAppReply.upsert({
        where: { messageId: row.replyMessageId },
        update: { approvedAt: row.likedAt, approvedByPhone: row.ownerPhone, ...(captain ? { captainId: captain.id } : {}) },
        create: {
          messageId: row.replyMessageId,
          senderPhone: row.captainPhone,
          jobId: row.jobId,
          captainId: captain?.id,
          body: String(records.get(row.replyMessageId)?.textMessage ?? "تم"),
          approvedAt: row.likedAt,
          approvedByPhone: row.ownerPhone
        }
      });
    }
    const result = await chargeApprovedUnchargedReplies(tx, true, THURSDAY_MIDNIGHT);
    return { applied: true as const, found, charged: result.charged, skipped: result.skipped };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 180_000, maxWait: 10_000 });
}

/**
 * Takes every owner-liked commission that was never charged and completes any missing debit or credit of a charged
 * job. Scheduled runs preserve balance limits; an explicit admin repair may allow a negative balance.
 */
export async function repairCommissions(historyCount = 300, allowNegativeBalance = false) {
  let history: Awaited<ReturnType<typeof backfillReplyApprovalsFromHistory>> | null = null;
  let historyError: string | null = null;
  let droppedLikesRestored = false;
  try {
    const backlogPending = !(await prisma.maintenanceRun.findUnique({ where: { id: LIKE_BACKLOG_RUN_ID } }));
    const droppedLikesPending = !(await prisma.maintenanceRun.findUnique({ where: { id: DROPPED_LIKES_RUN_ID } }));
    history = await backfillReplyApprovalsFromHistory(
      droppedLikesPending ? Math.max(historyCount, 5000) : backlogPending ? Math.max(historyCount, 1000) : historyCount,
      droppedLikesPending
    );
    droppedLikesRestored = droppedLikesPending;
  } catch (error) {
    historyError = error instanceof Error ? error.message : String(error);
  }
  const repaired = await prisma.$transaction(async (tx) => {
    const backlogDone = await tx.maintenanceRun.findUnique({ where: { id: LIKE_BACKLOG_RUN_ID } });
    const overdraftUsed = allowNegativeBalance &&
      !(await tx.maintenanceRun.findUnique({ where: { id: ADMIN_OVERDRAFT_RUN_ID } }));
    // Claimed inside the transaction so the below-zero charge of the one-time audit happens exactly once.
    const droppedLikesAudit = droppedLikesRestored &&
      !(await tx.maintenanceRun.findUnique({ where: { id: DROPPED_LIKES_RUN_ID } }));
    if (droppedLikesAudit) await tx.maintenanceRun.create({ data: { id: DROPPED_LIKES_RUN_ID } });
    const likes = await chargeApprovedUnchargedReplies(tx, overdraftUsed || droppedLikesAudit);
    if (!backlogDone) await tx.maintenanceRun.create({ data: { id: LIKE_BACKLOG_RUN_ID } });
    const audit = await runCommissionAudit(tx);
    const runAt = Date.now();
    let entriesCreated = 0;
    let repairedJobs = 0;
    const insufficientJobs: string[] = [];
    for (const issue of audit.issues) {
      if (!issue.repairable) continue;
      // Skip a job whose missing debits would push any balance below zero.
      const netByCaptain = new Map<string, number>();
      for (const entry of issue.missingEntries) {
        netByCaptain.set(entry.captainId, (netByCaptain.get(entry.captainId) ?? 0) + entry.amountFils);
      }
      const balances = await tx.captain.findMany({
        where: { id: { in: [...netByCaptain.keys()] } },
        select: { id: true, balanceFils: true }
      });
      if (!overdraftUsed && balances.some((captain) => captain.balanceFils + (netByCaptain.get(captain.id) ?? 0) < 0)) {
        insufficientJobs.push(issue.jobId);
        continue;
      }
      repairedJobs += 1;
      for (const [index, entry] of issue.missingEntries.entries()) {
        const captain = await tx.captain.update({
          where: { id: entry.captainId },
          data: { balanceFils: { increment: entry.amountFils } }
        });
        await tx.ledgerEntry.create({
          data: {
            captainId: captain.id,
            type: entry.type as LedgerType,
            amountFils: entry.amountFils,
            balanceAfterFils: captain.balanceFils,
            description: entry.amountFils > 0 ? "تصحيح جرد: إضافة عمولة لم تُضف" : "تصحيح جرد: خصم عمولة لم يُخصم",
            reference: issue.jobId,
            idempotencyKey: `audit-repair:${issue.jobId}:${entry.captainId}:${entry.type}:${entry.amountFils}:${runAt}:${index}`
          }
        });
        entriesCreated += 1;
      }
    }
    if (overdraftUsed) await tx.maintenanceRun.create({ data: { id: ADMIN_OVERDRAFT_RUN_ID } });
    return { likedCharged: likes.charged, likedSkipped: likes.skipped, repairedJobs, entriesCreated, insufficientJobs, overdraftUsed };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 60_000, maxWait: 10_000 });
  return { ...repaired, history, historyError, audit: await runCommissionAudit(prisma) };
}
