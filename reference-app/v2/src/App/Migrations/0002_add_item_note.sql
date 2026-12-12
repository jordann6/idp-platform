-- v2: an optional note. Nullable with no default, so it is instant on any
-- table size, existing rows stay valid, and v1 (which names its columns)
-- keeps working on this schema after a rollback.
ALTER TABLE items ADD COLUMN note text;
