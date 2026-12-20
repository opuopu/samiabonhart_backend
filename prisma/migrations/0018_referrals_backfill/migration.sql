-- The oldest admin becomes the owner (new enum values cannot be used in the migration that adds them).
UPDATE "admin_users" SET "role" = 'OWNER'
WHERE "id" = (SELECT "id" FROM "admin_users" WHERE "role" = 'ADMIN' ORDER BY "createdAt" ASC, "id" ASC LIMIT 1);

-- Agency codes gave free Plus before this was a choice.
UPDATE "creator_access_codes" SET "grantsPlus" = true WHERE "kind" = 'AGENCY';

-- Signup source from the codes already used.
UPDATE "users" u SET "signupSource" = (CASE WHEN c."kind" = 'AGENCY' THEN 'AGENCY_CODE' ELSE 'PERSONAL_INVITE' END)::"SignupSource"
FROM "creator_access_redemptions" r JOIN "creator_access_codes" c ON c."id" = r."codeId"
WHERE r."userId" = u."id";
UPDATE "users" u SET "signupSource" = 'FRIEND_INVITE'
WHERE u."signupSource" = 'NONE' AND EXISTS (
  SELECT 1 FROM "credit_entries" e WHERE e."userId" = u."id" AND e."reason" = 'invite:redeemed:' || u."id");

-- Two-step login is required now: end the admin sessions that were opened without it.
UPDATE "refresh_tokens" t SET "revokedAt" = now()
FROM "users" u WHERE t."userId" = u."id" AND u."role" = 'ADMIN' AND t."revokedAt" IS NULL;
