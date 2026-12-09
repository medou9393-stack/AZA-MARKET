-- AZA MARKET: read-only audit of the existing Supabase public schema.
-- Run in Supabase SQL Editor. This query does not create, alter, or delete anything.
-- It returns one JSON document describing tables, columns, constraints,
-- indexes, RLS status/policies, and public functions.

WITH table_info AS (
  SELECT
    c.table_schema,
    c.table_name,
    jsonb_agg(
      jsonb_build_object(
        'column', c.column_name,
        'type', c.data_type,
        'udt', c.udt_name,
        'nullable', c.is_nullable = 'YES',
        'default', c.column_default,
        'ordinal', c.ordinal_position
      ) ORDER BY c.ordinal_position
    ) AS columns
  FROM information_schema.columns c
  WHERE c.table_schema = 'public'
  GROUP BY c.table_schema, c.table_name
),
constraints_info AS (
  SELECT
    tc.table_schema,
    tc.table_name,
    jsonb_agg(
      jsonb_build_object(
        'name', tc.constraint_name,
        'type', tc.constraint_type,
        'definition', pg_get_constraintdef(pc.oid)
      ) ORDER BY tc.constraint_name
    ) AS constraints
  FROM information_schema.table_constraints tc
  JOIN pg_constraint pc
    ON pc.conname = tc.constraint_name
   AND pc.conrelid = (quote_ident(tc.table_schema) || '.' || quote_ident(tc.table_name))::regclass
  WHERE tc.table_schema = 'public'
  GROUP BY tc.table_schema, tc.table_name
),
indexes_info AS (
  SELECT
    schemaname AS table_schema,
    tablename AS table_name,
    jsonb_agg(jsonb_build_object('name', indexname, 'definition', indexdef) ORDER BY indexname) AS indexes
  FROM pg_indexes
  WHERE schemaname = 'public'
  GROUP BY schemaname, tablename
),
rls_info AS (
  SELECT
    n.nspname AS table_schema,
    c.relname AS table_name,
    c.relrowsecurity AS rls_enabled,
    c.relforcerowsecurity AS rls_forced,
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'name', p.polname,
          'command', p.polcmd,
          'permissive', p.polpermissive,
          'roles', ARRAY(
            SELECT CASE WHEN role_oid = 0 THEN 'public' ELSE pg_get_userbyid(role_oid) END
            FROM unnest(p.polroles) AS role_oid
          ),
          'using', pg_get_expr(p.polqual, p.polrelid),
          'check', pg_get_expr(p.polwithcheck, p.polrelid)
        ) ORDER BY p.polname
      ) FILTER (WHERE p.oid IS NOT NULL),
      '[]'::jsonb
    ) AS policies
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_policy p ON p.polrelid = c.oid
  WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
  GROUP BY n.nspname, c.relname, c.relrowsecurity, c.relforcerowsecurity
),
functions_info AS (
  SELECT jsonb_agg(
    jsonb_build_object(
      'name', p.proname,
      'arguments', pg_get_function_identity_arguments(p.oid),
      'returns', pg_get_function_result(p.oid),
      'security_definer', p.prosecdef,
      'volatility', p.provolatile
    ) ORDER BY p.proname, pg_get_function_identity_arguments(p.oid)
  ) AS functions
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.prokind IN ('f','p')
)
SELECT jsonb_pretty(jsonb_build_object(
  'generated_at', now(),
  'schema', 'public',
  'tables', COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object(
        'table', t.table_name,
        'columns', t.columns,
        'constraints', COALESCE(ci.constraints, '[]'::jsonb),
        'indexes', COALESCE(ii.indexes, '[]'::jsonb),
        'rls_enabled', ri.rls_enabled,
        'rls_forced', ri.rls_forced,
        'policies', COALESCE(ri.policies, '[]'::jsonb)
      ) ORDER BY t.table_name
    )
    FROM table_info t
    LEFT JOIN constraints_info ci USING (table_schema, table_name)
    LEFT JOIN indexes_info ii USING (table_schema, table_name)
    LEFT JOIN rls_info ri USING (table_schema, table_name)
  ), '[]'::jsonb),
  'functions', COALESCE((SELECT functions FROM functions_info), '[]'::jsonb)
)) AS aza_market_schema_audit;
