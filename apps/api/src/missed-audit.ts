import { prisma } from "./db";
import { config } from "./config";
import { fetchGroupHistory, resolveGroupSenderPhone } from "./whatsapp-client";
import { phoneFromChatId } from "./money";
import { extractPriceAfterLabel } from "./pricing";
import { isLikeReaction } from "./reactions";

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
};

/** Lists replies after `since` that the post's owner liked (👍) but that are not charged, with why. Read-only. */
export async function findMissedLikedReplies(since: Date): Promise<{ liked: number; charged: number; missed: MissedReply[] }> {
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
  let liked = 0;
  let charged = 0;
  const missed: MissedReply[] = [];
  const seen = new Set<string>();
  for (const { actor, target, reaction, ts } of latest.values()) {
    if (!isLikeReaction(reaction) || ts < fromTs || seen.has(target)) continue;
    const reply = byId.get(target);
    if (!reply) continue;
    const postId = quotedId(reply);
    const post = postId ? byId.get(postId) : undefined;
    const ownerPhone = post ? await phoneOf(str(post.senderId)) : null;
    if (!ownerPhone || ownerPhone !== actor) continue;
    seen.add(target);
    liked += 1;
    const stored = await prisma.whatsAppReply.findUnique({ where: { messageId: target }, select: { status: true } });
    if (stored?.status === "CHARGED") {
      charged += 1;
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
      reason
    });
  }
  return { liked, charged, missed };
}
