-- Hash of a JSON value used by sweep SQL (e.g. to group records by their normalized data).
-- jsonb has a canonical text form (sorted keys, no insignificant whitespace), so equal
-- values always produce the same hash.
CREATE OR REPLACE FUNCTION sweep_hash(value jsonb) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$ SELECT encode(sha256(convert_to(value::text, 'UTF8')), 'hex') $$;
