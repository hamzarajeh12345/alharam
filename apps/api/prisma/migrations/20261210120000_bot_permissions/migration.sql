ALTER TABLE "AppSettings" ADD COLUMN "botPermissions" JSONB NOT NULL DEFAULT '{}'::jsonb;
