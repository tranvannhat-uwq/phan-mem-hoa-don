BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '20s';

-- A small authenticated clock endpoint for display and manual-date validation.
-- New automatic confirmations omit date so rpc_confirm_order uses database now().
CREATE OR REPLACE FUNCTION public.rpc_order_server_time() RETURNS timestamptz
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = pg_catalog
AS $$ SELECT clock_timestamp() $$;
REVOKE ALL ON FUNCTION public.rpc_order_server_time() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_order_server_time() TO authenticated;

INSERT INTO public.schema_migrations(version, description)
VALUES ('0145', 'Server clock for invoice timestamps independent of the device clock')
ON CONFLICT (version) DO NOTHING;
NOTIFY pgrst, 'reload schema';
COMMIT;
