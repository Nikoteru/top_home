CREATE TABLE IF NOT EXISTS estimate_catalog (
  id text PRIMARY KEY,
  data jsonb NOT NULL CHECK (
    jsonb_typeof(data) = 'object'
    AND data->>'id' IS NOT DISTINCT FROM id
    AND data->>'type' IS NOT NULL
    AND data->>'type' IN ('work', 'material')
    AND data->>'title' IS NOT NULL
    AND length(btrim(data->>'title')) > 0
    AND data->>'revision' IS NOT DISTINCT FROM revision::text
  ),
  position bigint NOT NULL,
  revision bigint NOT NULL CHECK (revision > 0),
  unit_id text GENERATED ALWAYS AS (NULLIF(data->>'unitId', '')) STORED NOT NULL
    REFERENCES estimate_units (id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  source_key text GENERATED ALWAYS AS (NULLIF(data#>>'{source,key}', '')) STORED UNIQUE
);
