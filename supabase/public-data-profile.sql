-- AZA MARKET: read-only data profile for the audited public schema.
-- Safe to run in Supabase SQL Editor. This query performs SELECTs only.
-- It does not change rows, schema, policies, functions, or permissions.

WITH
counts AS (
  SELECT jsonb_build_object(
    'categories', (SELECT count(*) FROM public.categories),
    'customers', (SELECT count(*) FROM public.customers),
    'products', (SELECT count(*) FROM public.products),
    'orders', (SELECT count(*) FROM public.orders),
    'order_items', (SELECT count(*) FROM public.order_items)
  ) AS value
),
id_ranges AS (
  SELECT jsonb_build_object(
    'categories_max_id', (SELECT max(id) FROM public.categories),
    'customers_max_id', (SELECT max(id) FROM public.customers),
    'products_max_id', (SELECT max(id) FROM public.products),
    'orders_max_id', (SELECT max(id) FROM public.orders),
    'order_items_max_id', (SELECT max(id) FROM public.order_items)
  ) AS value
),
duplicate_emails AS (
  SELECT COALESCE(
    jsonb_agg(jsonb_build_object('email_lower', email_key, 'rows', row_count)),
    '[]'::jsonb
  ) AS value
  FROM (
    SELECT lower(trim(email)) AS email_key, count(*) AS row_count
    FROM public.customers
    WHERE email IS NOT NULL AND trim(email) <> ''
    GROUP BY lower(trim(email))
    HAVING count(*) > 1
    ORDER BY count(*) DESC, lower(trim(email))
    LIMIT 100
  ) d
),
orphans AS (
  SELECT jsonb_build_object(
    'products_missing_category', (
      SELECT count(*) FROM public.products p
      LEFT JOIN public.categories c ON c.id = p.category_id
      WHERE p.category_id IS NOT NULL AND c.id IS NULL
    ),
    'orders_missing_customer', (
      SELECT count(*) FROM public.orders o
      LEFT JOIN public.customers c ON c.id = o.customer_id
      WHERE o.customer_id IS NOT NULL AND c.id IS NULL
    ),
    'items_missing_order', (
      SELECT count(*) FROM public.order_items i
      LEFT JOIN public.orders o ON o.id = i.order_id
      WHERE i.order_id IS NOT NULL AND o.id IS NULL
    ),
    'items_missing_product', (
      SELECT count(*) FROM public.order_items i
      LEFT JOIN public.products p ON p.id = i.product_id
      WHERE i.product_id IS NOT NULL AND p.id IS NULL
    ),
    'items_null_order_id', (SELECT count(*) FROM public.order_items WHERE order_id IS NULL),
    'items_null_product_id', (SELECT count(*) FROM public.order_items WHERE product_id IS NULL)
  ) AS value
),
order_statuses AS (
  SELECT COALESCE(
    jsonb_agg(jsonb_build_object('status', status, 'rows', row_count) ORDER BY status),
    '[]'::jsonb
  ) AS value
  FROM (
    SELECT status, count(*) AS row_count
    FROM public.orders
    GROUP BY status
  ) s
),
order_totals AS (
  SELECT COALESCE(
    jsonb_agg(jsonb_build_object(
      'order_id', order_id,
      'order_total', order_total,
      'items_total', items_total,
      'difference', order_total - items_total
    ) ORDER BY abs(order_total - items_total) DESC),
    '[]'::jsonb
  ) AS value
  FROM (
    SELECT o.id AS order_id, o.total AS order_total,
           COALESCE(sum(i.quantity * i.unit_price), 0) AS items_total
    FROM public.orders o
    LEFT JOIN public.order_items i ON i.order_id = o.id
    GROUP BY o.id, o.total
    HAVING abs(o.total - COALESCE(sum(i.quantity * i.unit_price), 0)) > 0.01
    ORDER BY abs(o.total - COALESCE(sum(i.quantity * i.unit_price), 0)) DESC
    LIMIT 100
  ) t
)
SELECT jsonb_pretty(jsonb_build_object(
  'profiled_at', now(),
  'read_only', true,
  'row_counts', counts.value,
  'maximum_ids', id_ranges.value,
  'duplicate_customer_emails_case_insensitive', duplicate_emails.value,
  'foreign_key_orphans_and_null_links', orphans.value,
  'order_status_distribution', order_statuses.value,
  'orders_with_item_total_mismatch_first_100', order_totals.value
)) AS aza_market_public_data_profile
FROM counts, id_ranges, duplicate_emails, orphans, order_statuses, order_totals;
