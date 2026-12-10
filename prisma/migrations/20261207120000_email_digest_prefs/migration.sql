-- Weekly friend-activity digest: an on-by-default toggle, plus the set of
-- media types to leave out of its count (empty = count all four).
--
-- Both columns carry defaults, so existing accounts land on "digest on,
-- nothing muted" without a backfill step.
--
-- Generated offline with `prisma migrate diff --from-schema-datamodel`
-- against the previous schema, not `migrate dev` — the local .env points
-- DATABASE_URL at production (see CLAUDE.md), where migrate dev's shadow
-- database would be a very bad idea.

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "digestMutedTypes" "MediaType"[] DEFAULT ARRAY[]::"MediaType"[],
ADD COLUMN     "emailWeeklyDigest" BOOLEAN NOT NULL DEFAULT true;
