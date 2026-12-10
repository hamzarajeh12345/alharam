-- Keep a copy of the accounts before the change.
CREATE TABLE IF NOT EXISTS "CaptainActivationBackup20261210" AS SELECT "id", "fullName", "phone", "status" FROM "Captain";

-- Every account that is not suspended becomes active. An account without a name uses its phone number until the
-- captain picks a name on the next sign-in; names captains already chose are kept.
UPDATE "Captain"
SET "status" = 'ACTIVE',
    "fullName" = COALESCE(NULLIF(TRIM("fullName"), ''), "phone")
WHERE "status" <> 'SUSPENDED';
