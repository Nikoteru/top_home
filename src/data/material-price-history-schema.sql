CREATE TABLE IF NOT EXISTS material_price_history (
  id text COLLATE "C" PRIMARY KEY,
  catalog_id text NOT NULL,
  changed_at timestamptz NOT NULL,
  origin_key text UNIQUE,
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'
    AND data->>'id' IS NOT DISTINCT FROM id
    AND data->>'catalogId' IS NOT DISTINCT FROM catalog_id)
);

CREATE INDEX IF NOT EXISTS material_price_history_catalog_time_idx ON material_price_history (catalog_id, changed_at DESC, id DESC);

CREATE OR REPLACE FUNCTION material_price_history_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'material_price_history is append-only' USING ERRCODE = '55000';
END;
$$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'material_price_history'::regclass AND tgname = 'material_price_history_no_mutation') THEN
    CREATE TRIGGER material_price_history_no_mutation BEFORE UPDATE OR DELETE ON material_price_history
      FOR EACH ROW EXECUTE FUNCTION material_price_history_immutable();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'material_price_history'::regclass AND tgname = 'material_price_history_no_truncate') THEN
    CREATE TRIGGER material_price_history_no_truncate BEFORE TRUNCATE ON material_price_history
      FOR EACH STATEMENT EXECUTE FUNCTION material_price_history_immutable();
  END IF;
END $$;
