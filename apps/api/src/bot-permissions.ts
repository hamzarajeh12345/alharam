import { prisma } from "./db";

/** Bot switches set from the admin panel. Missing values use these defaults, which match what the bot already did. */
export type BotPermissions = {
  /** Delete captains' messages that have no account, or that are not a price with a type. */
  deleteCaptainViolations: boolean;
  /** Delete stickers from captains. */
  deleteStickers: boolean;
  /** Delete every message from anyone who is not an admin. */
  deleteAllExceptAdmins: boolean;
  /** Add a captain to the group as soon as the account is created or activated. */
  autoAddCaptains: boolean;
  /** Phone numbers the bot treats as admins, in the normalized 962... form. */
  extraAdminPhones: string[];
};

export const DEFAULT_BOT_PERMISSIONS: BotPermissions = {
  deleteCaptainViolations: true,
  deleteStickers: true,
  deleteAllExceptAdmins: false,
  autoAddCaptains: false,
  extraAdminPhones: []
};

export async function getBotPermissions(): Promise<BotPermissions> {
  const row = await prisma.appSettings.findUnique({ where: { id: "default" }, select: { botPermissions: true } });
  const stored = (row?.botPermissions ?? {}) as Partial<BotPermissions>;
  const result = { ...DEFAULT_BOT_PERMISSIONS };
  for (const key of Object.keys(DEFAULT_BOT_PERMISSIONS) as Array<keyof BotPermissions>) {
    if (key === "extraAdminPhones") {
      if (Array.isArray(stored.extraAdminPhones)) result.extraAdminPhones = stored.extraAdminPhones.filter((value): value is string => typeof value === "string");
    } else if (typeof stored[key] === "boolean") {
      (result as Record<string, unknown>)[key] = stored[key];
    }
  }
  return result;
}
