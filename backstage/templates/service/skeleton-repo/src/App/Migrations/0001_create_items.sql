-- v1 schema. Later releases only add to it, so the previous image keeps
-- working against a newer schema and a rollback needs no data rollback.
CREATE TABLE items (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name       text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
    created_at timestamptz NOT NULL DEFAULT now()
);
