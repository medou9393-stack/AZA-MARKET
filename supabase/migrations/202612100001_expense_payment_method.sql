BEGIN;
ALTER TABLE aza_app.expenses
  ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'unknown'
  CHECK (payment_method IN ('cash','card','bank','other','unknown'));
CREATE INDEX IF NOT EXISTS idx_expenses_payment_created
  ON aza_app.expenses(payment_method,created_at);
COMMIT;
