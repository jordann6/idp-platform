-- v2-broken, on purpose (ADR-0029, scenario B3): the note made required.
-- On an empty database this succeeds and every test passes. On any database
-- holding v1 rows it fails (23502, column contains null values), so the
-- service never reports ready and the deploy must not count as successful.
ALTER TABLE items ADD COLUMN note text NOT NULL;
