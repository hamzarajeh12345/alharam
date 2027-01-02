import { config } from "./config";
import { hasMention } from "./mentions";
import { phoneFromChatId } from "./money";
import { markGroupMessageDeleted, saveGroupMessage } from "./message-store";

// The bot's only link to WhatsApp: Green API (green-api.com). Green API keeps the WhatsApp session on its own servers
// and sends every group message to POST /webhooks/green-api; the app sends, reacts and reads the group through its
// HTTP API. Messages are kept in the message store and go through the processing pipeline in the same shape as before.

type IncomingWebhook = {
  typeWebhook: "incomingMessageReceived";
  idMessage: string;
  timestamp?: number;
  senderData: { chatId: string; sender: string };
  messageData: Record<string, unknown>;
};
export type SocketStatus = "not_linked" | "connecting" | "waiting_for_qr" | "connected" | "logged_out";
type Json = Record<string, unknown>;

let status: SocketStatus = "not_linked";
let lastError: string | null = null;
let lastQrImage: string | null = null;
let botWid: string | null = null;
let webhookChecked = false;
let incomingHandler: ((webhook: IncomingWebhook) => Promise<void>) | null = null;
let historyHandler: ((stored: number) => void) | null = null;

export class GreenApiRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "GreenApiRequestError";
  }
}

export class WhatsAppNotConnectedError extends Error {
  constructor() {
    super("واتساب غير متصل حالياً. افتح حسابك على Green API وتأكد إنه الرقم مربوط (Authorized).");
    this.name = "WhatsAppNotConnectedError";
  }
}

function greenConfig(): { url: string; instanceId: string; token: string } {
  const { greenApiUrl, greenApiInstanceId, greenApiToken } = config;
  if (!greenApiInstanceId || !greenApiToken) {
    throw new Error("Green API غير مضبوط: لازم GREEN_API_INSTANCE_ID و GREEN_API_TOKEN.");
  }
  return { url: greenApiUrl, instanceId: greenApiInstanceId, token: greenApiToken };
}

export function isGreenApiConfigured(): boolean {
  return Boolean(config.greenApiInstanceId && config.greenApiToken);
}

async function greenApi<T>(method: string, body?: Json): Promise<T> {
  const { url, instanceId, token } = greenConfig();
  const response = await fetch(`${url}/waInstance${instanceId}/${method}/${token}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000)
  });
  const text = await response.text();
  let data: unknown = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new GreenApiRequestError(`Green API ${method}: رد غير مفهوم (${response.status}).`, response.status);
  }
  if (!response.ok) {
    const message = typeof data === "object" && data && "message" in data ? String((data as Json).message) : text.slice(0, 200);
    throw new GreenApiRequestError(`Green API ${method} (${response.status}): ${message}`, response.status);
  }
  return data as T;
}

function connectedGroup(): string {
  if (status !== "connected") throw new WhatsAppNotConnectedError();
  if (!config.whatsappGroupId) throw new Error("WHATSAPP_GROUP_ID is not set.");
  return config.whatsappGroupId;
}

export function onSocketGroupMessage(handler: (webhook: IncomingWebhook) => Promise<void>): void {
  incomingHandler = handler;
}

/** Called after missed group messages were pulled from the Green API journal, with how many were stored. */
export function onSocketHistorySynced(handler: (stored: number) => void): void {
  historyHandler = handler;
}

/** Green API finds a message by its id alone; kept so callers stay unchanged. */
export function rememberMessageParticipant(_messageId: string, _senderId: string, _overwrite = false): void {
  // Nothing to remember.
}

export function isSocketConnected(): boolean {
  return status === "connected";
}

export function getSocketState(): {
  status: SocketStatus;
  qr: string | null;
  /** A ready QR image (data URL) from Green API while the number is not linked. */
  qrImage: string | null;
  phone: string | null;
  error: string | null;
  code: number | null;
  retryAt: string | null;
} {
  return {
    status,
    qr: null,
    qrImage: lastQrImage,
    phone: botWid ? botWid.split("@")[0]! : null,
    error: lastError,
    code: null,
    retryAt: null
  };
}

/** Deletes a group message for everyone. */
export async function deleteViaSocket(messageId: string): Promise<void> {
  // The bot never deletes messages; a rejected reply only gets the ❎ reaction.
  await rejectViaSocket(messageId);
}

/** Marks a rejected group message with a green ❎ reaction from the bot instead of deleting it. */
/** The bot never marks or deletes messages any more (no ❎): commissions are charged even below zero. */
export async function rejectViaSocket(messageId: string): Promise<void> {
  console.info(`Not marking message ${messageId}: the bot never reacts to messages.`);
}

/** One-off admin action: puts a reaction on a group message. Nothing in the bot calls this on its own. */
export async function reactViaSocket(messageId: string, reaction: string): Promise<unknown> {
  const groupId = connectedGroup();
  return greenApi("sendReaction", { chatId: groupId, idMessage: messageId, reaction });
}

/** Reads one group message from Green API (used to check the instance knows it before reacting). */
export async function getGroupMessageViaSocket(messageId: string): Promise<unknown> {
  const groupId = connectedGroup();
  return greenApi("getMessage", { chatId: groupId, idMessage: messageId });
}

export type SocketGroupParticipant = { ids: string[]; isAdmin: boolean };
const PARTICIPANTS_CACHE_MS = 60_000;
let participantsCache: { at: number; participants: SocketGroupParticipant[] } | null = null;

/** Group members read from WhatsApp, cached for a minute; `fresh` skips the cache. */
export async function getGroupParticipantsViaSocket(fresh = false): Promise<SocketGroupParticipant[]> {
  if (!fresh && participantsCache && Date.now() - participantsCache.at < PARTICIPANTS_CACHE_MS) return participantsCache.participants;
  const groupId = connectedGroup();
  let data: {
    owner?: string;
    participants?: Array<{ id?: string; lid?: string; participantId?: string; phoneNumber?: string; isAdmin?: boolean; isSuperAdmin?: boolean }>;
  };
  try {
    data = await greenApi<typeof data>("getGroupData", { groupId });
  } catch (error) {
    // A fresh read is for decisions about membership (the weekly floor, the captains list): it must fail loudly.
    if (fresh) throw error;
    // A quota or network failure must not stop message handling: fall back to the last known list.
    console.warn("getGroupData failed; using cached participants", error instanceof Error ? error.message : error);
    if (participantsCache) {
      participantsCache = { at: Date.now(), participants: participantsCache.participants };
      return participantsCache.participants;
    }
    participantsCache = { at: Date.now(), participants: [] };
    return [];
  }
  const participants = (data.participants ?? []).map((participant) => {
    const ids = [participant.phoneNumber, participant.id, participant.participantId, participant.lid]
      .filter((id): id is string => Boolean(id))
      .map((id) => (/^\d+$/.test(id) ? `${id}@c.us` : id));
    return {
      ids,
      isAdmin: Boolean(participant.isAdmin || participant.isSuperAdmin || (data.owner && ids.includes(data.owner)))
    };
  });
  participantsCache = { at: Date.now(), participants };
  return participants;
}

export type ParticipantUpdateResult = { done: string[]; failed: Array<{ phone: string; status: string }> };

/** Adds or removes members one at a time (only used for a manual add from the admin). */
export async function updateParticipantsViaSocket(phones: string[], action: "add" | "remove"): Promise<ParticipantUpdateResult> {
  const groupId = connectedGroup();
  const done: string[] = [];
  const failed: Array<{ phone: string; status: string }> = [];
  for (const phone of phones) {
    try {
      const method = action === "add" ? "addGroupParticipant" : "removeGroupParticipant";
      const result = await greenApi<Json>(method, { groupId, participantChatId: `${phone}@c.us` });
      const ok = action === "add" ? result.addParticipant === true : result.removeParticipant === true;
      if (ok) done.push(phone);
      else failed.push({ phone, status: "refused" });
    } catch (error) {
      failed.push({ phone, status: error instanceof Error ? error.message : String(error) });
    }
  }
  participantsCache = null;
  return { done, failed };
}

/** The bot works only in the configured group: it never sends private messages. */
export async function sendPrivateViaSocket(phone: string, _message: string): Promise<void> {
  console.info(`Private message to ${phone} not sent: the bot works only in the group.`);
}

/** The bot never sends messages, not even in the group: its only action is the ❎ reaction. */
export async function sendViaSocket(_message: string): Promise<void> {
  console.info("Group message not sent: the bot never sends messages.");
}

// ---------------------------------------------------------------------------------------------------------------------
// Incoming messages

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function obj(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : undefined;
}

/**
 * Converts a Green API message (a webhook's messageData, or a journal record) into the shape the pipeline reads.
 * Returns null for messages the pipeline does not need.
 */
function toPipelineData(source: Json): Json | null {
  const type = str(source.typeMessage);
  if (!type) return null;
  const extended = obj(source.extendedTextMessageData) ?? obj(source.extendedTextMessage);
  const quoted = obj(source.quotedMessage);
  if (type === "reactionMessage") {
    return {
      typeMessage: "reactionMessage",
      reactionMessageData: { text: str(extended?.text) ?? str(source.textMessage) ?? "", stanzaId: str(quoted?.stanzaId) ?? str(extended?.stanzaId) }
    };
  }
  const file = obj(source.fileMessageData);
  const text = str(obj(source.textMessageData)?.textMessage) ?? str(extended?.text) ?? str(source.textMessage) ??
    str(file?.caption) ?? str(source.caption);
  const stanzaId = str(extended?.stanzaId) ?? str(quoted?.stanzaId);
  const quotedParticipant = str(extended?.participant) ?? str(quoted?.participant);
  const quotedText = str(quoted?.textMessage) ?? str(obj(quoted?.extendedTextMessage)?.text) ?? str(quoted?.caption);
  const mentionList = (extended?.mentionedJidList ?? source.mentionedJidList) as Array<string | null> | undefined;
  const mentioned = hasMention(text, Array.isArray(mentionList) ? mentionList : undefined);
  return {
    typeMessage: type === "quotedMessage" ? "extendedTextMessage" : type,
    ...(mentioned ? { hasMention: true } : {}),
    ...(text ? { textMessageData: { textMessage: text } } : {}),
    ...(stanzaId ? {
      extendedTextMessageData: { text: text ?? "", stanzaId },
      quotedMessage: {
        stanzaId,
        ...(quotedText ? { textMessage: quotedText } : {}),
        ...(quotedParticipant ? { participant: quotedParticipant } : {})
      }
    } : {})
  };
}

/** Saves one group message in the store in the journal shape recovery reads. */
async function storeRecord(id: string, senderId: string, timestamp: number, data: Json, fromMe: boolean): Promise<void> {
  const text = str(obj(data.textMessageData)?.textMessage);
  await saveGroupMessage(id, senderId, timestamp, {
    type: "incoming",
    idMessage: id,
    // The group it came from, so a change of group never mixes the old group's messages into recovery.
    chatId: config.whatsappGroupId,
    timestamp,
    senderId,
    typeMessage: data.typeMessage,
    ...(fromMe ? { fromMe: true } : {}),
    ...(text ? { textMessage: text } : {}),
    ...(data.quotedMessage ? { quotedMessage: data.quotedMessage } : {}),
    ...(data.reactionMessageData ? { reactionMessageData: data.reactionMessageData } : {}),
    ...(data.hasMention ? { hasMention: true } : {})
  });
}

/**
 * Handles one Green API webhook. Group messages from members are stored and processed; the bot number's own
 * reactions (review markers) are only stored; deleted messages are marked. Everything else is ignored.
 */
export async function handleGreenApiWebhook(body: Json): Promise<void> {
  const typeWebhook = str(body.typeWebhook);
  if (typeWebhook === "stateInstanceChanged") {
    applyState(str(body.stateInstance));
    return;
  }
  const incoming = typeWebhook === "incomingMessageReceived";
  const fromPhone = typeWebhook === "outgoingMessageReceived";
  if (!incoming && !fromPhone) return;
  const groupId = config.whatsappGroupId;
  const senderData = obj(body.senderData);
  const messageData = obj(body.messageData);
  const idMessage = str(body.idMessage);
  if (!groupId || !senderData || !messageData || !idMessage || str(senderData.chatId) !== groupId) return;
  const wid = str(obj(body.instanceData)?.wid);
  if (wid) botWid = wid;
  const timestamp = Number(body.timestamp ?? 0) || Math.floor(Date.now() / 1000);

  if (str(messageData.typeMessage) === "deletedMessage") {
    const deletedId = str(obj(messageData.deletedMessageData)?.stanzaId) ?? str(messageData.stanzaId);
    if (deletedId) await markGroupMessageDeleted(deletedId);
    return;
  }
  const data = toPipelineData(messageData);
  if (!data) return;
  // The bot phone's own reactions are the admin's review markers and are only stored. Its other messages (a "تم"
  // typed on the bot phone) are checked like any captain's.
  if (fromPhone && data.typeMessage === "reactionMessage") {
    await storeRecord(idMessage, wid ?? str(senderData.sender) ?? "", timestamp, data, true);
    return;
  }
  const sender = fromPhone ? wid ?? botWid ?? str(senderData.sender) : str(senderData.sender);
  if (!sender) return;
  await storeRecord(idMessage, sender, timestamp, data, false);
  if (incomingHandler) {
    await incomingHandler({ typeWebhook: "incomingMessageReceived", idMessage, timestamp, senderData: { chatId: groupId, sender }, messageData: data });
  }
}

/**
 * Pulls the group's latest messages from the Green API journal and stores the ones the webhook missed.
 * The caller runs commission recovery after.
 */
export async function requestRecentGroupHistory(hours: number): Promise<{ batches: number; messages: number; reachedBack: string | null; complete: boolean }> {
  const groupId = connectedGroup();
  const cutoff = Math.floor(Date.now() / 1000) - hours * 60 * 60;
  const history = await greenApi<Json[]>("getChatHistory", { chatId: groupId, count: 100 });
  let messages = 0;
  let oldest: number | null = null;
  for (const entry of Array.isArray(history) ? history : []) {
    const id = str(entry.idMessage);
    const timestamp = Number(entry.timestamp ?? 0);
    if (!id || !timestamp || timestamp < cutoff) continue;
    const data = toPipelineData(entry);
    if (!data) continue;
    const outgoing = entry.type === "outgoing";
    // Messages the app itself sent through the API are not the bot phone's own.
    if (outgoing && entry.sendByApi === true) continue;
    const sender = outgoing ? botWid ?? str(entry.senderId) ?? "" : str(entry.senderId) ?? "";
    if (!sender) continue;
    await storeRecord(id, sender, timestamp, data, outgoing && data.typeMessage === "reactionMessage");
    messages += 1;
    oldest = oldest === null ? timestamp : Math.min(oldest, timestamp);
  }
  if (messages) historyHandler?.(messages);
  return { batches: 1, messages, reachedBack: oldest ? new Date(oldest * 1000).toISOString() : null, complete: true };
}

/**
 * Stores every group message WhatsApp still has from `since` (unix seconds) on, asking Green API for as much history
 * as it gives and retrying when it asks to slow down. Returns how far back it reached.
 */
export async function requestGroupHistorySince(since: number): Promise<{ messages: number; fetched: number; reachedBack: string | null }> {
  const groupId = connectedGroup();
  let history: Json[] = [];
  for (const count of [5000, 3000, 1000, 500]) {
    let done = false;
    for (let attempt = 0; attempt < 4 && !done; attempt += 1) {
      try {
        const result = await greenApi<Json[]>("getChatHistory", { chatId: groupId, count });
        history = Array.isArray(result) ? result : [];
        done = true;
      } catch (error) {
        console.warn(`getChatHistory count=${count} attempt ${attempt + 1} failed:`, error);
        await new Promise((resolve) => setTimeout(resolve, 5_000 * (attempt + 1)));
      }
    }
    if (done) break;
  }
  let messages = 0;
  let oldest: number | null = null;
  for (const entry of history) {
    const id = str(entry.idMessage);
    const timestamp = Number(entry.timestamp ?? 0);
    if (!id || !timestamp) continue;
    oldest = oldest === null ? timestamp : Math.min(oldest, timestamp);
    if (timestamp < since) continue;
    const data = toPipelineData(entry);
    if (!data) continue;
    const outgoing = entry.type === "outgoing";
    if (outgoing && entry.sendByApi === true) continue;
    const sender = outgoing ? botWid ?? str(entry.senderId) ?? "" : str(entry.senderId) ?? "";
    if (!sender) continue;
    await storeRecord(id, sender, timestamp, data, outgoing && data.typeMessage === "reactionMessage");
    messages += 1;
  }
  return { messages, fetched: history.length, reachedBack: oldest ? new Date(oldest * 1000).toISOString() : null };
}

// ---------------------------------------------------------------------------------------------------------------------
// Link state

function applyState(state: string | undefined): void {
  if (state === "authorized") {
    status = "connected";
    lastError = null;
    lastQrImage = null;
  } else if (state === "notAuthorized") {
    status = "waiting_for_qr";
  } else if (state === "starting") {
    status = "connecting";
  } else {
    status = "not_linked";
    if (state) lastError = `Green API: ${state}`;
  }
}

/** Points the Green API webhook at this server, only when it is not already set (changing settings reboots it). */
async function ensureWebhookSettings(): Promise<void> {
  if (webhookChecked) return;
  const webhookUrl = config.greenApiWebhookUrl;
  if (!webhookUrl) {
    console.warn("Green API webhook URL is unknown; set GREEN_API_WEBHOOK_URL.");
    return;
  }
  const current = await greenApi<Json>("getSettings");
  if (str(current.wid)) botWid = str(current.wid)!;
  const wanted: Json = {
    webhookUrl,
    webhookUrlToken: config.greenApiWebhookToken ?? "",
    incomingWebhook: "yes",
    outgoingMessageWebhook: "yes",
    outgoingAPIMessageWebhook: "no",
    outgoingWebhook: "no",
    stateWebhook: "yes",
    deletedMessageWebhook: "yes",
    enableMessagesHistory: "yes"
  };
  const changed = Object.entries(wanted).filter(([key, value]) => key !== "webhookUrlToken" && current[key] !== value);
  if (changed.length || (config.greenApiWebhookToken && current.webhookUrlToken !== config.greenApiWebhookToken)) {
    await greenApi("setSettings", wanted);
    console.info(`Green API webhook set to ${webhookUrl}.`);
  }
  webhookChecked = true;
}

/** Reads the link state from Green API, with a fresh QR image while the number is not linked. */
export async function refreshLinkState(withQr = false): Promise<void> {
  if (!isGreenApiConfigured()) {
    status = "not_linked";
    lastError = "Green API غير مضبوط بعد (GREEN_API_INSTANCE_ID و GREEN_API_TOKEN).";
    return;
  }
  try {
    const state = await greenApi<{ stateInstance?: string }>("getStateInstance");
    applyState(state.stateInstance);
    await ensureWebhookSettings().catch((error: unknown) => console.warn("Could not check Green API webhook settings:", error));
    if (withQr && status === "waiting_for_qr") {
      const qr = await greenApi<{ type?: string; message?: string }>("qr");
      lastQrImage = qr.type === "qrCode" && qr.message ? `data:image/png;base64,${qr.message}` : null;
    }
  } catch (error) {
    status = "not_linked";
    lastError = error instanceof Error ? error.message : String(error);
  }
}

export async function hasStoredSession(): Promise<boolean> {
  return isGreenApiConfigured();
}

export async function startWhatsAppSocket(): Promise<void> {
  await refreshLinkState(true);
}

/** Runs every minute: keeps the link state fresh and the webhook pointed at this server. */
export async function ensureWhatsAppSocket(): Promise<void> {
  await refreshLinkState();
}

export function stopWhatsAppSocket(): void {
  // Green API keeps the session; nothing to close.
}

/** Unlinks the number on Green API, so a new QR can be scanned. */
export async function logoutWhatsAppSocket(): Promise<void> {
  await greenApi("logout").catch((error: unknown) => console.warn("Green API logout failed:", error));
  status = "logged_out";
  webhookChecked = false;
  await refreshLinkState(true);
}

/** The bot number, from Green API's settings. */
export function botPhoneFromLink(): string | null {
  return botWid ? phoneFromChatId(botWid) : null;
}

