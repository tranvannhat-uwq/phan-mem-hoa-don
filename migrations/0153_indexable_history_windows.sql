BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='15s';

-- One statement, same SELECT policies as PostgREST. Never accept a relation,
-- column name or SQL expression from a caller. Rebuild membership and ordering
-- even when all rows in the old result are unchanged.
CREATE OR REPLACE FUNCTION public.rpc_list_delta(p_kind text, p_known text[] DEFAULT '{}',
  p_start timestamptz DEFAULT NULL, p_end timestamptz DEFAULT NULL,
  p_search text DEFAULT NULL, p_ids text[] DEFAULT '{}', p_limit integer DEFAULT 500)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
DECLARE
  src text;
  result jsonb;
  date_filter text;
BEGIN
  PERFORM public.require_authenticated_profile();
  IF cardinality(p_known)>5000 OR octet_length(array_to_string(p_known,''))>320000
    OR cardinality(p_ids)>10000 OR octet_length(array_to_string(p_ids,''))>512000
    OR length(p_search)>256 OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'Invalid list request' USING ERRCODE='22023';
  END IF;
  CASE p_kind
    WHEN 'customers' THEN src:='SELECT c.* FROM (SELECT
      id,code,name,phone,phone2,email,facebook,birthday,gender,avatar_url,province,ward,
      customer_group_id,company_name,tax_code,invoice_address,address,status,created_by,
      assigned_brand,brand_discounts,shipping_support,debt,total_transaction,total_return,
      net_revenue,imported_debt_baseline,imported_total_transaction_baseline,
      imported_total_return_baseline,imported_net_revenue_baseline,imported_last_order_at_baseline,
      imported_created_at_baseline,financial_baseline_imported_at,last_order_at,last_payment_at,
      notes,pricelist_id,default_price_list_id,managed_by,created_at,updated_at,deleted_at
      FROM public.customers) c ORDER BY c.id';
    WHEN 'products' THEN src:='SELECT p.* FROM public.products p ORDER BY p.code,p.id';
    WHEN 'sales_returns' THEN src:='SELECT r.* FROM public.sales_returns r ORDER BY r.id';
    WHEN 'sales_return_items' THEN src:='SELECT i.* FROM public.sales_return_items i ORDER BY i.id';
    WHEN 'draft_orders' THEN src:='SELECT d.* FROM public.draft_orders d ORDER BY d.id';
    WHEN 'orders' THEN
      -- Keep order_date visible to the index, so RLS need only check the
      -- selected window. Legacy orders without a business date use created_at.
      date_filter:=$q$(
        (($2 IS NULL OR o.order_date >= $2) AND ($3 IS NULL OR o.order_date < $3))
        OR (o.order_date IS NULL AND ($2 IS NULL OR o.created_at >= $2)
            AND ($3 IS NULL OR o.created_at < $3))
      )$q$;
      src:='SELECT o.* FROM public.orders o WHERE '||date_filter||
        ' ORDER BY o.order_date DESC,o.created_at DESC,o.id';
      IF p_search IS NOT NULL THEN
        -- Keep the independent per-branch limits of the three legacy requests.
        src:='WITH w AS MATERIALIZED (SELECT o.* FROM public.orders o WHERE '||date_filter||'
            AND (o.customer_name ILIKE $4 OR o.id ILIKE $4 OR o.customer_id=ANY($5)))
          SELECT * FROM w WHERE id IN (
            (SELECT id FROM w WHERE customer_name ILIKE $4 ORDER BY order_date DESC,created_at DESC,id LIMIT $6)
            UNION
            (SELECT id FROM w WHERE id ILIKE $4 ORDER BY order_date DESC,created_at DESC,id LIMIT $6)
            UNION
            (SELECT id FROM w WHERE customer_id=ANY($5) ORDER BY order_date DESC,created_at DESC,id LIMIT $6)
          ) ORDER BY order_date DESC,created_at DESC,id';
      END IF;
    ELSE RAISE EXCEPTION 'Invalid list' USING ERRCODE='22023';
  END CASE;
  -- Send column names once. Changed rows are serialized just once so the
  -- browser can compute the same validator without rounding decimals.
  EXECUTE $q$
    WITH known AS (
      SELECT token,min(idx) idx FROM unnest($1) WITH ORDINALITY k(token,idx) GROUP BY token
    ), rows AS MATERIALIZED (
      SELECT row_number() over () AS pos, to_jsonb(r) AS body
      FROM ($q$||src||$q$ LIMIT 5001) r
    ), layout AS (
      SELECT coalesce(jsonb_agg(key ORDER BY key COLLATE "C"),'[]')::text cols
      FROM jsonb_object_keys((SELECT body FROM rows LIMIT 1)) key
    ), packed AS MATERIALIZED (
      SELECT pos,(SELECT jsonb_agg(value ORDER BY key COLLATE "C")::text FROM jsonb_each(body)) wire
      FROM rows WHERE (SELECT count(*) FROM rows)<=5000
    ), tagged AS (
      SELECT pos,wire,CASE WHEN cardinality($1)>0 THEN
        encode(sha256(convert_to((SELECT cols FROM layout)||wire,'UTF8')),'base64') END token
      FROM packed
    )
    SELECT CASE WHEN (SELECT count(*) FROM rows)>5000 THEN jsonb_build_object('paged',true)
      ELSE jsonb_build_object('version',1,'count',count(*),'cols',(SELECT cols FROM layout),
        'rows',coalesce(jsonb_agg(
        CASE WHEN k.idx IS NULL THEN to_jsonb(t.wire)
          ELSE to_jsonb(k.idx) END
        ORDER BY t.pos),'[]'::jsonb)) END
    FROM tagged t LEFT JOIN known k ON k.token=t.token
  $q$ INTO result USING p_known,p_start,p_end,'%'||p_search||'%',p_ids,p_limit;
  RETURN result;
END $fn$;
REVOKE ALL ON FUNCTION public.rpc_list_delta(text,text[],timestamptz,timestamptz,text,text[],integer) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.rpc_list_delta(text,text[],timestamptz,timestamptz,text,text[],integer) TO authenticated;

INSERT INTO public.schema_migrations(version,description)
VALUES ('0153','Use the indexed order date for conditional history and search');
NOTIFY pgrst,'reload schema';
COMMIT;
