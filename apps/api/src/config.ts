import "dotenv/config";
import { config as loadRootEnv } from "dotenv";
import path from "node:path";

loadRootEnv({ path: path.resolve(__dirname, "../../.env") });

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

/**
 * The group owner's number: never removed from the group, never has messages deleted and is never balance-checked,
 * whatever the environment says.
 */
const GROUP_OWNER_PHONE = "0797907580";

const whatsappGroupId = process.env.WHATSAPP_GROUP_ID;
const greenApiInstanceId = process.env.GREEN_API_INSTANCE_ID || undefined;
const publicDomain = process.env.RAILWAY_PUBLIC_DOMAIN;

export const config = {
  port: Number(process.env.PORT ?? process.env.API_PORT ?? 4000),
  databaseUrl: required("DATABASE_URL"),
  jwtSecret: required("JWT_SECRET"),
  whatsappGroupId: whatsappGroupId && /^\d+$/.test(whatsappGroupId)
    ? `${whatsappGroupId}@g.us`
    : whatsappGroupId,
  excludedAdminPhones: [GROUP_OWNER_PHONE, ...(process.env.WHATSAPP_EXCLUDED_PHONES || "")
    .split(/[;,\s]+/).filter(Boolean)],
  captainAppUrl: process.env.CAPTAIN_APP_URL ?? "http://localhost:3001",
  adminAppUrl: process.env.ADMIN_APP_URL ?? "http://localhost:3002",
  customerAppUrl: process.env.CUSTOMER_APP_URL ?? "http://localhost:3000",
  // Green API: the WhatsApp link. Each instance has its own host, named after the first 4 digits of its id.
  greenApiInstanceId,
  greenApiToken: process.env.GREEN_API_TOKEN || undefined,
  greenApiUrl: (process.env.GREEN_API_URL ||
    (greenApiInstanceId ? `https://${greenApiInstanceId.slice(0, 4)}.api.greenapi.com` : "https://api.green-api.com")).replace(/\/$/, ""),
  greenApiWebhookToken: process.env.GREEN_API_WEBHOOK_TOKEN || undefined,
  greenApiWebhookUrl: process.env.GREEN_API_WEBHOOK_URL || (publicDomain ? `https://${publicDomain}/webhooks/green-api` : undefined),
  timezone: process.env.TZ ?? "Asia/Amman",
  adminContactPhone: process.env.ADMIN_CONTACT_PHONE ?? "0797907580"
};
