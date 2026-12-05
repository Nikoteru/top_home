-- Only the role CHECK is replaced. Account rows and their JSON are untouched.
-- Run inside a transaction; the lock also excludes concurrent account writes.
LOCK TABLE top_home.admin_accounts IN ACCESS EXCLUSIVE MODE;

DO $migration$
DECLARE
  existing record;
  expression text;
  id_attribute smallint;
BEGIN
  SELECT attnum INTO STRICT id_attribute FROM pg_attribute
    WHERE attrelid = 'top_home.admin_accounts'::regclass AND attname = 'id' AND NOT attisdropped;

  IF EXISTS (SELECT 1 FROM top_home.admin_accounts WHERE id NOT IN ('admin', 'superadmin', 'manager')) THEN
    RAISE EXCEPTION 'Unsupported account role; migration stopped';
  END IF;

  -- PostgreSQL gives the original inline CHECK the name admin_accounts_id_check.
  -- Refuse to drop a constraint with an unexpected type, column, or expression,
  -- even if its name happens to match one of these two known constraints.
  FOR existing IN
    SELECT conname, contype, conkey, pg_get_expr(conbin, conrelid) AS definition
    FROM pg_constraint
    WHERE conrelid = 'top_home.admin_accounts'::regclass
      AND conname IN ('admin_accounts_id_check', 'admin_accounts_role_check')
  LOOP
    expression := regexp_replace(existing.definition, '[[:space:]]', '', 'g');
    IF existing.contype <> 'c' OR existing.conkey <> ARRAY[id_attribute]
      OR expression IS NULL OR expression NOT IN (
        '(id=ANY(ARRAY[''admin''::text,''superadmin''::text]))',
        '(id=ANY(ARRAY[''admin''::text,''superadmin''::text,''manager''::text]))'
      ) THEN
      RAISE EXCEPTION 'Unexpected account role constraint; migration stopped';
    END IF;
  END LOOP;

  ALTER TABLE top_home.admin_accounts DROP CONSTRAINT IF EXISTS admin_accounts_id_check;
  ALTER TABLE top_home.admin_accounts DROP CONSTRAINT IF EXISTS admin_accounts_role_check;
  ALTER TABLE top_home.admin_accounts ADD CONSTRAINT admin_accounts_role_check
    CHECK (id IN ('admin', 'superadmin', 'manager')) NOT VALID;
  ALTER TABLE top_home.admin_accounts VALIDATE CONSTRAINT admin_accounts_role_check;
END;
$migration$;
