-- Fine-grained staff permissions. Admin accounts always bypass this list.
ALTER TABLE aza_app.users
  ADD COLUMN IF NOT EXISTS permissions TEXT[] NOT NULL DEFAULT ARRAY['pos','cash']::TEXT[];

UPDATE aza_app.users
SET permissions = ARRAY['pos','cash']::TEXT[]
WHERE role = 'staff' AND permissions IS NULL;

ALTER TABLE aza_app.users
  ALTER COLUMN permissions SET DEFAULT ARRAY['pos','cash']::TEXT[];

DO $body$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'users_permissions_allowed'
      AND conrelid = 'aza_app.users'::regclass
  ) THEN
    ALTER TABLE aza_app.users
      ADD CONSTRAINT users_permissions_allowed
      CHECK (permissions <@ ARRAY[
        'cash','pos','orders','scanner','inventory.read','inventory.adjust',
        'products.manage','categories.manage','suppliers.manage','purchases.manage',
        'customers.manage','expenses.manage','reports.view'
      ]::TEXT[]);
  END IF;
END $body$;
