import { prisma } from "./db";
import { config } from "./config";
import { fetchGroupHistory, resolveGroupSenderPhone } from "./whatsapp-client";
import { phoneFromChatId } from "./money";
import { extractPriceAfterLabel } from "./pricing";
import { isLikeReaction } from "./reactions";
import bcrypt from "bcryptjs";
import { JobCategory, Prisma } from "@prisma/client";
import { recordJobFromMessage } from "./whatsapp";
import { chargeReplyDirect } from "./accounting";

type Rec = Record<string, unknown>;
const str = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);
const obj = (value: unknown): Rec | undefined => (value && typeof value === "object" ? (value as Rec) : undefined);

function textOf(entry: Rec): string {
  return str(entry.textMessage) ?? str(obj(entry.extendedTextMessage)?.text) ?? str(obj(entry.textMessageData)?.textMessage) ??
    str(obj(entry.extendedTextMessageData)?.text) ?? "";
}

function quotedId(entry: Rec): string | undefined {
  return str(obj(entry.quotedMessage)?.stanzaId) ?? str(obj(entry.quotedMessage)?.idMessage) ??
    str(obj(entry.extendedTextMessage)?.stanzaId) ?? str(obj(entry.extendedTextMessageData)?.stanzaId);
}

export type MissedReply = {
  replyMessageId: string;
  at: string;
  captainPhone: string | null;
  ownerPhone: string | null;
  postText: string;
  replyText: string;
  reason: string;
  postMessageId: string | null;
  fullPostText: string;
};

/** Lists replies after `since` that the post's owner liked (👍) but that are not charged, with why. Read-only. */
export async function findMissedLikedReplies(since: Date): Promise<{ hundred: unknown; liked: number; charged: number; missed: MissedReply[]; chargedIds: string[]; ignored: Record<string, number> }> {
  const fromTs = Math.floor(since.getTime() / 1000);
  const history = (await fetchGroupHistory(50000)).filter((entry) => Number(entry.timestamp ?? 0) >= fromTs - 3 * 86400);
  const byId = new Map<string, Rec>();
  for (const entry of history) {
    const id = str(entry.idMessage);
    if (id) byId.set(id, entry);
  }
  const phoneCache = new Map<string, string | null>();
  const phoneOf = async (senderId: string | undefined): Promise<string | null> => {
    if (!senderId) return null;
    if (phoneCache.has(senderId)) return phoneCache.get(senderId)!;
    const phone = phoneFromChatId(senderId) ?? (await resolveGroupSenderPhone(senderId).catch(() => null));
    phoneCache.set(senderId, phone);
    return phone;
  };
  // Latest reaction per actor and target.
  const latest = new Map<string, { actor: string; target: string; reaction: string; ts: number }>();
  const reactions = history
    .filter((entry) => (str(entry.typeMessage) ?? "") === "reactionMessage")
    .sort((a, b) => Number(a.timestamp ?? 0) - Number(b.timestamp ?? 0));
  for (const entry of reactions) {
    const data = obj(entry.reactionMessageData) ?? obj(entry.reactionMessage) ?? obj(entry.extendedTextMessageData) ?? {};
    const reaction = (str(data.text) ?? str(data.reaction) ?? "").replace(/\uFE0F/g, "").trim();
    const target = str(data.stanzaId) ?? str(obj(entry.quotedMessage)?.stanzaId);
    const actor = await phoneOf(str(entry.senderId));
    if (!target || !actor) continue;
    latest.set(`${actor}|${target}`, { actor, target, reaction, ts: Number(entry.timestamp ?? 0) });
  }
  // Every reply with a 💯 from the bot phone (the admin's own marks and the audit's): is it charged?
  const hundred = { total: 0, charged: 0, notCharged: [] as Array<{ id: string; at: string; status: string | null; text: string; post: string }> };
  for (const { actor, target, reaction, ts } of latest.values()) {
    if (reaction !== "\u{1F4AF}" || actor !== "962790905611" || ts < fromTs) continue;
    hundred.total += 1;
    const stored = await prisma.whatsAppReply.findUnique({ where: { messageId: target }, select: { status: true } });
    if (stored?.status === "CHARGED") { hundred.charged += 1; continue; }
    const r = byId.get(target);
    const p = r ? quotedId(r) : undefined;
    hundred.notCharged.push({
      id: target,
      at: r ? new Date(Number(r.timestamp ?? 0) * 1000).toISOString() : "",
      status: stored?.status ?? null,
      text: r ? textOf(r).slice(0, 40) : "",
      post: p && byId.get(p) ? textOf(byId.get(p)!).slice(0, 80) : ""
    });
  }
  let liked = 0;
  let charged = 0;
  const missed: MissedReply[] = [];
  const chargedIds: string[] = [];
  const otherOwnerReactions: Record<string, number> = {};
  const ignored = { noReplyStored: 0, notAReply: 0, postNotStored: 0, ownerUnknown: 0, notOwner: 0 };
  const seen = new Set<string>();
  for (const { actor, target, reaction, ts } of latest.values()) {
    if (ts < fromTs || seen.has(target)) continue;
    if (!isLikeReaction(reaction)) {
      const r = byId.get(target);
      const p = r ? quotedId(r) : undefined;
      const post = p ? byId.get(p) : undefined;
      if (post && (await phoneOf(str(post.senderId))) === actor) otherOwnerReactions[reaction || "(removed)"] = (otherOwnerReactions[reaction || "(removed)"] ?? 0) + 1;
      continue;
    }
    const reply = byId.get(target);
    if (!reply) { ignored.noReplyStored += 1; continue; }
    const postId = quotedId(reply);
    if (!postId) { ignored.notAReply += 1; continue; }
    const post = byId.get(postId);
    if (!post) { ignored.postNotStored += 1; continue; }
    const ownerPhone = await phoneOf(str(post.senderId));
    if (!ownerPhone) { ignored.ownerUnknown += 1; continue; }
    if (ownerPhone !== actor) { ignored.notOwner += 1; continue; }
    seen.add(target);
    liked += 1;
    const stored = await prisma.whatsAppReply.findUnique({ where: { messageId: target }, select: { status: true } });
    if (stored?.status === "CHARGED") {
      charged += 1;
      chargedIds.push(target);
      continue;
    }
    const captainPhone = await phoneOf(str(reply.senderId));
    const captain = captainPhone
      ? await prisma.captain.findUnique({ where: { phone: captainPhone }, select: { status: true } })
      : null;
    const job = postId && config.whatsappGroupId
      ? await prisma.whatsAppJob.findUnique({
        where: { groupId_sourceMessageId: { groupId: config.whatsappGroupId, sourceMessageId: postId } },
        select: { id: true, status: true }
      })
      : null;
    const postText = textOf(post!);
    const priced = postText.split(/\r?\n/).some((line) => extractPriceAfterLabel(line) !== null);
    const reason = !captainPhone ? "رقم الكابتن مش معروف"
      : !captain ? "الكابتن ما عنده حساب"
        : captain.status !== "ACTIVE" ? `حساب الكابتن ${captain.status}`
          : !job ? (priced ? "الطلب ما انسجل" : "السعر ما انقرأ")
            : job.status !== "PENDING" ? `الطلب ${job.status}`
              : stored ? `الرد ${stored.status}` : "الرد ما انسجل";
    missed.push({
      replyMessageId: target,
      at: new Date(Number(reply.timestamp ?? 0) * 1000).toISOString(),
      captainPhone,
      ownerPhone,
      postText: postText.slice(0, 160),
      replyText: textOf(reply).slice(0, 60),
      reason,
      postMessageId: postId ?? null,
      fullPostText: postText
    });
  }
  return { hundred, liked, charged, missed, chargedIds, ignored: { ...ignored, otherOwnerReactions: otherOwnerReactions as unknown as number } };
}

async function ensureCaptain(phone: string, created: string[]): Promise<{ id: string; status: string }> {
  const existing = await prisma.captain.findUnique({ where: { phone }, select: { id: true, status: true } });
  if (existing) return existing;
  const passwordHash = await bcrypt.hash("123456", 12);
  const captain = await prisma.captain.create({
    data: { phone, fullName: phone, passwordHash, status: "ACTIVE" },
    select: { id: true, status: true }
  });
  created.push(phone);
  return captain;
}

/**
 * One-off: charges every reply the owner liked since `since` that is still not charged. Opens accounts for numbers
 * without one (password 123456), and a post with no price is charged like one rider (the minimum).
 */
export async function chargeMissedLikedReplies(since: Date, apply: boolean): Promise<{
  missed: number;
  charged: Array<{ captainPhone: string; ownerPhone: string; amountFils: number; replyMessageId: string; post: string }>;
  skipped: Array<{ replyMessageId: string; reason: string }>;
  accountsCreated: string[];
}> {
  const { missed } = await findMissedLikedReplies(since);
  const groupId = config.whatsappGroupId!;
  const charged: Array<{ captainPhone: string; ownerPhone: string; amountFils: number; replyMessageId: string; post: string }> = [];
  const skipped: Array<{ replyMessageId: string; reason: string }> = [];
  const accountsCreated: string[] = [];
  if (!apply) return { missed: missed.length, charged, skipped: missed.map((m) => ({ replyMessageId: m.replyMessageId, reason: m.reason })), accountsCreated };
  const settings = await prisma.appSettings.findUniqueOrThrow({ where: { id: "default" } });
  for (const item of missed) {
    try {
      if (!item.captainPhone || !item.ownerPhone || !item.postMessageId) {
        skipped.push({ replyMessageId: item.replyMessageId, reason: item.reason });
        continue;
      }
      if (item.captainPhone === item.ownerPhone) {
        skipped.push({ replyMessageId: item.replyMessageId, reason: "صاحب الطلب رد على طلبه" });
        continue;
      }
      const captain = await ensureCaptain(item.captainPhone, accountsCreated);
      const owner = await ensureCaptain(item.ownerPhone, accountsCreated);
      if (captain.status !== "ACTIVE") await prisma.captain.update({ where: { id: captain.id }, data: { status: "ACTIVE" } });
      const at = new Date(item.at);
      let job = await prisma.whatsAppJob.findUnique({
        where: { groupId_sourceMessageId: { groupId, sourceMessageId: item.postMessageId } },
        select: { id: true }
      });
      if (!job && item.fullPostText) {
        await recordJobFromMessage(groupId, item.postMessageId, item.ownerPhone, item.fullPostText, at).catch(() => false);
        job = await prisma.whatsAppJob.findUnique({
          where: { groupId_sourceMessageId: { groupId, sourceMessageId: item.postMessageId } },
          select: { id: true }
        });
      }
      if (!job) {
        // No price written: charged like one rider.
        job = await prisma.whatsAppJob.create({
          data: {
            groupId,
            sourceMessageId: item.postMessageId,
            sourceSenderPhone: item.ownerPhone,
            sourceText: item.fullPostText || "[بدون سعر]",
            priceDinars: 1,
            riderPriceDinars: 1,
            category: JobCategory.RIDER,
            commissionFils: settings.riderCommissionPerFiveFils,
            riderCommissionFils: settings.riderCommissionPerFiveFils,
            createdAt: at
          },
          select: { id: true }
        });
      }
      const jobId = job.id;
      const result = await prisma.$transaction(async (tx) => {
        let reply = await tx.whatsAppReply.findUnique({ where: { messageId: item.replyMessageId } });
        if (reply?.status === "CHARGED") return null;
        if (reply) {
          reply = await tx.whatsAppReply.update({
            where: { id: reply.id },
            data: { jobId, captainId: captain.id, approvedAt: reply.approvedAt ?? at, approvedByPhone: item.ownerPhone }
          });
        } else {
          reply = await tx.whatsAppReply.create({
            data: {
              messageId: item.replyMessageId,
              senderPhone: item.captainPhone!,
              jobId,
              captainId: captain.id,
              body: item.replyText || "[رد]",
              approvedAt: at,
              approvedByPhone: item.ownerPhone,
              createdAt: at
            }
          });
        }
        return chargeReplyDirect(tx, jobId, reply.id, captain.id, owner.id);
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      if (result) {
        charged.push({
          captainPhone: item.captainPhone,
          ownerPhone: item.ownerPhone,
          amountFils: result.amountFils,
          replyMessageId: item.replyMessageId,
          post: item.postText.slice(0, 60)
        });
      }
    } catch (error) {
      skipped.push({ replyMessageId: item.replyMessageId, reason: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    }
  }
  return { missed: missed.length, charged, skipped, accountsCreated };
}
