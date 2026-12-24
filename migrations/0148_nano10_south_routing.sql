BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '25s';

-- The original warehouse uses product IDs. Do not use the customer's revenue
-- brand for routing a mixed invoice. Previously recorded positions stay intact.
CREATE FUNCTION private.nano10_mn_product(p_product_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM public.products p LEFT JOIN public.brands b ON b.id=p.brand_id
    WHERE p.id=p_product_id AND coalesce(b.name,p.brand)='NANO10 MN'
  )
$fn$;
REVOKE ALL ON FUNCTION private.nano10_mn_product(text) FROM PUBLIC, anon, authenticated;

-- Keep the established activation, paused queue, budget and return rules.
-- Refuse schema drift rather than silently installing a partial filter.
DO $route$
DECLARE patch record; src text; target text;
BEGIN
  FOR patch IN SELECT * FROM (VALUES
    ('private.inventory_apply_order_core(text)',
      'IF position.sku IS NULL THEN',
      'IF private.nano10_mn_product(position.sku) THEN CONTINUE; END IF;
    IF position.sku IS NULL THEN'),
    ('private.inventory_sync_order(text)',
      'IF control.sync_enabled THEN',
      'IF NOT EXISTS (
        SELECT 1 FROM public.order_items i WHERE i.order_id=p_order_id
          AND NOT private.nano10_mn_product(coalesce(nullif(i.variant_id, ''''),i.product_id))
        UNION ALL
        SELECT 1 FROM public.inventory_order_positions pos WHERE pos.order_id=p_order_id
          AND NOT private.nano10_mn_product(pos.product_id)
      ) THEN
        DELETE FROM public.inventory_pending_orders WHERE order_id=p_order_id;
        RETURN;
      END IF;
      IF control.sync_enabled THEN'),
    ('public.rpc_inventory_count_context(text)',
      'PERFORM private.inventory_require_manager();',
      'PERFORM private.inventory_require_manager();
       IF private.nano10_mn_product(p_product_id) THEN RAISE EXCEPTION ''NANO10 MN được kiểm kê tại Kho Miền Nam.''; END IF;'),
    ('public.rpc_inventory_count_product(jsonb)',
      'product:=p_input#>>''{items,0,productId}'';',
      'product:=p_input#>>''{items,0,productId}'';
       IF private.nano10_mn_product(product) THEN RAISE EXCEPTION ''NANO10 MN được kiểm kê tại Kho Miền Nam.''; END IF;'),
    ('public.rpc_inventory_window(jsonb)',
      '''sync_active'',control.activated_at IS NOT NULL',
      '''sync_active'',control.activated_at IS NOT NULL AND NOT private.nano10_mn_product(row.value->>''product_id'')')
  ) AS t(signature, anchor, replacement)
  LOOP
    src := pg_get_functiondef(patch.signature::regprocedure);
    target := replace(src,patch.anchor,patch.replacement);
    IF array_length(string_to_array(src,patch.anchor),1)<>2 THEN
      RAISE EXCEPTION '0148: unexpected definition of %',patch.signature;
    END IF;
    EXECUTE target;
  END LOOP;
END $route$;
INSERT INTO public.schema_migrations(version,description)
VALUES ('0148','Keep NANO10 MN sales out of northern inventory synchronization');
COMMIT;
