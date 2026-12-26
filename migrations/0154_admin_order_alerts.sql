BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='15s';

-- Read the existing order ledger. Realtime is a wake-up signal only.
-- A new device starts at the server's clock. A reconnect can request overlapping
-- pages ordered by actual confirmation time, independent of invoice backdating.
CREATE FUNCTION public.rpc_admin_order_alerts(
  p_since timestamptz DEFAULT NULL, p_after_id text DEFAULT NULL,
  p_before timestamptz DEFAULT NULL, p_order_id text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path=pg_catalog,public AS $fn$
DECLARE
  actor public.profiles%ROWTYPE;
  boundary timestamptz := least(coalesce(p_before, statement_timestamp()), statement_timestamp());
  rows_out jsonb;
BEGIN
  actor := public.require_authenticated_profile();
  IF actor.role IS DISTINCT FROM 'admin' OR actor.is_external IS NOT FALSE
    OR actor.is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Admin required' USING ERRCODE='42501';
  END IF;
  IF p_order_id IS NULL AND p_since IS NULL THEN
    RETURN jsonb_build_object('until',boundary,'admin',coalesce(nullif(actor.display_name,''),'Admin'));
  END IF;
  IF length(p_after_id)>128 OR length(p_order_id)>128 THEN
    RAISE EXCEPTION 'Invalid cursor' USING ERRCODE='22023';
  END IF;

  WITH batch AS MATERIALIZED (
    SELECT o.id,o.customer_name,o.salesperson_id,o.created_by,o.confirmed_at,o.order_date,
      o.status,o.company_id, coalesce(o.total_payable,0)+coalesce(o.shipping_fee_amount,0) AS total,
      CASE WHEN p_order_id IS NOT NULL THEN o.items END AS items
    FROM public.orders o
    WHERE o.confirmed_at IS NOT NULL AND (
        (p_order_id IS NOT NULL AND o.id=p_order_id)
        OR (p_order_id IS NULL AND o.status='settled' AND o.confirmed_at<=boundary
          AND o.confirmed_at>=p_since AND
          (p_after_id IS NULL OR (o.confirmed_at,o.id)>(p_since,p_after_id)))
      )
    ORDER BY o.confirmed_at,o.id LIMIT 40
  )
  SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'id',b.id,'customer',coalesce(nullif(b.customer_name,''),'Khách lẻ'),
    'employee',coalesce(nullif(s.display_name,''),nullif(s.username,''),'Chưa xác định'),
    'total',b.total,'confirmed',b.confirmed_at,'status',b.status,
    'company',CASE WHEN p_order_id IS NOT NULL THEN b.company_id END,
    'date',CASE WHEN p_order_id IS NOT NULL THEN b.order_date END,
    'items',CASE WHEN p_order_id IS NOT NULL THEN (
       SELECT coalesce(jsonb_agg(jsonb_build_object(
        'name',coalesce(i->>'productName',i->>'name'),
        'code',coalesce(nullif(i->>'variantCode',''),i->>'productCode'),
        'pack',coalesce(i->>'packagingName',i->>'package'),
        'color',i->>'colorCode','qty',i->>'quantity','line',i->>'lineTotal'
       ) ORDER BY pos),'[]'::jsonb) FROM jsonb_array_elements(
         CASE WHEN jsonb_typeof(b.items)='array' THEN b.items ELSE '[]'::jsonb END
       ) WITH ORDINALITY a(i,pos)
     ) END
  )) ORDER BY b.confirmed_at,b.id),'[]'::jsonb) INTO rows_out
  FROM batch b LEFT JOIN LATERAL (
    SELECT p.display_name,p.username FROM public.profiles p
    WHERE coalesce(nullif(b.salesperson_id,''),b.created_by)
      IN (p.auth_user_id::text,p.id::text,p.username)
    ORDER BY (p.auth_user_id::text=b.salesperson_id) DESC NULLS LAST,p.id LIMIT 1
  ) s ON true;
  RETURN jsonb_build_object('until',boundary,'orders',rows_out);
END
$fn$;
REVOKE ALL ON FUNCTION public.rpc_admin_order_alerts(timestamptz,text,timestamptz,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_admin_order_alerts(timestamptz,text,timestamptz,text) TO authenticated;
INSERT INTO public.schema_migrations(version,description)
VALUES ('0154','Read-only confirmed order notifications for active internal administrators');
NOTIFY pgrst,'reload schema';
COMMIT;
