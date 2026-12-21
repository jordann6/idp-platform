-- v2-broken, on purpose (ADR-0029, scenario B3): the note made required.
-- On an empty database this succeeds and every test passes. On any database
-- holding rows without a note it fails (23502, column contains null values),
-- so the service never reports ready and the deploy must not count as
-- successful.
--
-- Its own key, 0003, not v2's 0002_add_item_note, because the migrator keys by file
-- name, so sharing v2's key made v2-broken skip its migration and go ready on
-- any database v2 had already migrated (found in the AWS session,
-- 2026-12-20). The column is added only if v2 has not added it, so the
-- failure is the same 23502 after v1 or after v2, and the whole file rolls
-- back with its transaction either way.
ALTER TABLE items ADD COLUMN IF NOT EXISTS note text;
ALTER TABLE items ALTER COLUMN note SET NOT NULL;
