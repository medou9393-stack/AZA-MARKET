-- Central AZA MARKET store settings, isolated from the existing public schema.
BEGIN;

CREATE TABLE IF NOT EXISTS aza_app.store_settings (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  store_name TEXT NOT NULL DEFAULT 'AZA MARKET',
  store_phone TEXT NOT NULL DEFAULT '',
  store_address TEXT NOT NULL DEFAULT '',
  invoice_footer TEXT NOT NULL DEFAULT 'شكراً لثقتكم في AZA MARKET',
  delivery_fee_per_600 NUMERIC(10,2) NOT NULL DEFAULT 10 CHECK (delivery_fee_per_600 >= 0),
  free_delivery_threshold NUMERIC(12,2) CHECK (free_delivery_threshold IS NULL OR free_delivery_threshold >= 0),
  delivery_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  pickup_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  notify_new_orders BOOLEAN NOT NULL DEFAULT TRUE,
  notify_low_stock BOOLEAN NOT NULL DEFAULT TRUE,
  default_low_stock_threshold NUMERIC(14,3) NOT NULL DEFAULT 5 CHECK (default_low_stock_threshold >= 0),
  updated_by BIGINT REFERENCES aza_app.users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO aza_app.store_settings (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

COMMIT;
