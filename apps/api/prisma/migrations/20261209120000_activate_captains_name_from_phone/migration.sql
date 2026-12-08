-- Keep a copy of the old names so nothing is lost.
CREATE TABLE IF NOT EXISTS "CaptainNameBackup" AS SELECT "id", "fullName", "phone", "status" FROM "Captain";

-- Every account that is not suspended becomes active, and its name is its phone number until the captain picks one.
UPDATE "Captain" SET "status" = 'ACTIVE', "fullName" = "phone" WHERE "status" <> 'SUSPENDED';
