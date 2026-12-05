CREATE TABLE IF NOT EXISTS expense_categories (
  id text PRIMARY KEY,
  revision integer NOT NULL CHECK (revision > 0),
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'
    AND data->>'id' IS NOT DISTINCT FROM id
    AND data->>'revision' IS NOT DISTINCT FROM revision::text
    AND data->>'title' IS NOT NULL AND length(btrim(data->>'title')) > 0
    AND jsonb_typeof(data->'archived') IS NOT DISTINCT FROM 'boolean')
);

CREATE TABLE IF NOT EXISTS expense_contracts (
  id text PRIMARY KEY,
  revision integer NOT NULL CHECK (revision > 0),
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'
    AND data->>'id' IS NOT DISTINCT FROM id
    AND data->>'revision' IS NOT DISTINCT FROM revision::text
    AND data->>'number' IS NOT NULL
    AND data->>'title' IS NOT NULL AND length(btrim(data->>'title')) > 0
    AND data->>'signedAt' IS NOT NULL AND data->>'signedAt' ~ '^\d{4}-\d{2}-\d{2}$'
    AND data->>'amount' IS NOT NULL AND (data->>'amount' = '' OR data->>'amount' ~ '^(0|[1-9]\d{0,17})\.\d{2}$')),
  lead_id text GENERATED ALWAYS AS (data->>'leadId') STORED NOT NULL
    REFERENCES leads (id) ON UPDATE RESTRICT ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS expense_contracts_lead_idx ON expense_contracts (lead_id);

CREATE TABLE IF NOT EXISTS expenses (
  id text PRIMARY KEY,
  revision integer NOT NULL CHECK (revision > 0),
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'
    AND data->>'id' IS NOT DISTINCT FROM id
    AND data->>'revision' IS NOT DISTINCT FROM revision::text
    AND data->>'date' IS NOT NULL AND data->>'date' ~ '^\d{4}-\d{2}-\d{2}$'
    AND data->>'amount' IS NOT NULL AND data->>'amount' ~ '^(0|[1-9]\d{0,17})\.\d{2}$'
    AND (data->>'amount')::numeric > 0),
  category_id text GENERATED ALWAYS AS (data->>'categoryId') STORED NOT NULL
    REFERENCES expense_categories (id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  contract_id text GENERATED ALWAYS AS (NULLIF(data->>'contractId', '')) STORED
    REFERENCES expense_contracts (id) ON UPDATE RESTRICT ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS expenses_category_idx ON expenses (category_id);
CREATE INDEX IF NOT EXISTS expenses_contract_idx ON expenses (contract_id);
