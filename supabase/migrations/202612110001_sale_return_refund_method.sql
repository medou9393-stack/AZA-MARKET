BEGIN;

ALTER TABLE aza_app.sale_returns
  ADD COLUMN IF NOT EXISTS refund_method TEXT NOT NULL DEFAULT 'unknown';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'sale_returns_refund_method_check'
      AND conrelid = 'aza_app.sale_returns'::regclass
  ) THEN
    ALTER TABLE aza_app.sale_returns
      ADD CONSTRAINT sale_returns_refund_method_check
      CHECK (refund_method IN ('cash','card','bank','other','unknown'));
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_sale_returns_refund_method_created
  ON aza_app.sale_returns(refund_method, created_at);

COMMIT;
