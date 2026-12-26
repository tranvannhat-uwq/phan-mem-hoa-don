BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='15s';

-- Match the web order history. Older APKs render employee as their only staff
-- label. Keep that field for them and distinguish both roles in new details.
CREATE OR REPLACE FUNCTION public.rpc_admin_order_alerts(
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
    SELECT o.id,o.customer_id,o.customer_name,o.customer_manager_id,o.created_by,o.confirmed_at,o.order_date,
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
  ), assignments AS (
    SELECT b.*,
      btrim(coalesce(nullif(c.managed_by,''),nullif(legacy.managed_by,''),b.customer_manager_id,'')) AS manager_ref,
      CASE WHEN p_order_id IS NOT NULL THEN coalesce(nullif(btrim(b.created_by),''),'admin') END AS creator_ref
    FROM batch b
    LEFT JOIN public.customers c ON c.id=nullif(b.customer_id,'')
    -- The web only tries matching the name if the order has no customer ID.
    LEFT JOIN LATERAL (
      SELECT old.managed_by FROM public.customers old
      WHERE nullif(b.customer_id,'') IS NULL AND b.customer_name<>''
        AND lower(old.name)=lower(b.customer_name)
      ORDER BY old.id LIMIT 1
    ) legacy ON true
  )
  SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'id',b.id,'customer',coalesce(nullif(b.customer_name,''),'Khách lẻ'),
    'employee',names.manager,
    'manager',CASE WHEN p_order_id IS NOT NULL THEN names.manager END,
    'creator',names.creator,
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
  FROM assignments b CROSS JOIN LATERAL (
    SELECT max(label) FILTER (WHERE is_manager) AS manager,
           max(label) FILTER (WHERE NOT is_manager) AS creator
    FROM (
      SELECT r.is_manager, CASE
        WHEN r.ref='' THEN 'Chưa phân công'
        WHEN r.ref IN ('null','undefined','Unknown','unassigned') OR starts_with(r.ref,'[object Object]')
          THEN CASE WHEN r.is_manager THEN 'Chưa bàn giao / Khác' ELSE 'Không xác định' END
        WHEN lower(r.ref) IN ('ctyabs','ctyabs@lendon.com') OR lower(r.ref) ~ 'abs[_-]japan'
          THEN 'ABS JAPAN (Công ty)'
        WHEN lower(r.ref) IN ('emp_hoa_ky','emp_hoaky') OR lower(r.ref) LIKE '%emp-hoa-ky%'
          THEN 'EMP Hoa Kỳ (Công ty)'
        WHEN nullif(person.display_name,'') IS NOT NULL THEN person.display_name
        WHEN strpos(r.ref,'@')>0 THEN split_part(r.ref,'@',1)
        WHEN r.is_manager THEN r.ref ELSE 'Không xác định'
      END AS label
      FROM (VALUES (true,b.manager_ref),(false,b.creator_ref)) AS r(is_manager,ref)
      LEFT JOIN LATERAL (
        SELECT p.display_name FROM public.profiles p
        WHERE r.ref<>'' AND (
          lower(r.ref) IN (lower(p.id),p.auth_user_id::text,lower(p.username))
          OR split_part(lower(p.username),'@',1)=split_part(lower(r.ref),'@',1))
        ORDER BY CASE WHEN lower(r.ref) IN (lower(p.id),p.auth_user_id::text,lower(p.username))
          THEN 0 ELSE 1 END,p.id LIMIT 1
      ) person ON true
      WHERE r.ref IS NOT NULL
    ) resolved
  ) names;
  RETURN jsonb_build_object('until',boundary,'orders',rows_out);
END
$fn$;
REVOKE ALL ON FUNCTION public.rpc_admin_order_alerts(timestamptz,text,timestamptz,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_admin_order_alerts(timestamptz,text,timestamptz,text) TO authenticated;
INSERT INTO public.schema_migrations(version,description)
VALUES ('0155','Match admin order alert manager and creator to web order history');
NOTIFY pgrst,'reload schema';
COMMIT;
