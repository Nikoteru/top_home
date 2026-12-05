CREATE TABLE IF NOT EXISTS material_price_settings (
  singleton boolean PRIMARY KEY CHECK (singleton),
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  revision bigint NOT NULL CHECK (revision >= 0)
);

CREATE TABLE IF NOT EXISTS material_price_runs (
  id text PRIMARY KEY,
  slot_key text NOT NULL UNIQUE,
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object' AND data->>'id' IS NOT DISTINCT FROM id),
  started_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS material_price_checks (
  id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES material_price_runs (id) ON DELETE RESTRICT,
  catalog_id text NOT NULL,
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object' AND data->>'id' IS NOT DISTINCT FROM id),
  checked_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS material_price_runs_started_at_idx ON material_price_runs (started_at DESC);
CREATE INDEX IF NOT EXISTS material_price_checks_run_idx ON material_price_checks (run_id, checked_at DESC);
CREATE INDEX IF NOT EXISTS material_price_checks_catalog_idx ON material_price_checks (catalog_id, checked_at DESC);
