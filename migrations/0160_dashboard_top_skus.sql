BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='20s';
DO $patch$
DECLARE
  d text:=replace(pg_get_functiondef('public.rpc_get_phase5_dashboard(jsonb)'::regprocedure),chr(13),'');
  r text:=replace(pg_get_functiondef('public.p108_dashboard_returns(jsonb,jsonb)'::regprocedure),chr(13),'');
  a int:=strpos(d,'''top_skus'', COALESCE');
  b int:=strpos(d,'''recent_orders'', COALESCE');
  c int:=strpos(r,'ELSIF field=''top_skus'' THEN');
  e int:=strpos(r,'ELSE'||chr(10)||'        SELECT jsonb_agg(jsonb_strip_nulls');
BEGIN
  IF a=0 OR b<=a OR c=0 OR e<=c OR strpos(d,'DASHBOARD_ACCESS_DENIED')=0
    OR strpos(d,'public.p108_dashboard_returns(result,p_filters)')=0
    OR strpos(r,'''series'',''top_skus''')=0 OR strpos(r,'IF total=0 THEN RETURN result;')=0
    OR strpos(r,'INTO rows_data,total,item_quantity')=0 THEN
    RAISE EXCEPTION '0160: unexpected dashboard definition';
  END IF;

  -- Keep every candidate inside the RPC until all returns have been applied.
  d:=left(d,a-1)||$sql$
    'top_skus', COALESCE((SELECT jsonb_agg(to_jsonb(s)) FROM (
      SELECT COALESCE(variant_code_snapshot,product_code_snapshot,'unknown') code,
        max(product_name_snapshot) name,
        sum(CASE WHEN sales_mode='gross' THEN quantity ELSE greatest(quantity-coalesce(returned_quantity,0),0) END) quantity,
        sum(CASE WHEN sales_mode='gross' THEN line_gross ELSE line_net END) amount
      FROM attributed_items GROUP BY 1
    ) s),'[]'::jsonb),
    $sql$||substr(d,b);

  -- Reuse scoped independent/cross-period returns. Do not merge the ranked list again.
  r:=left(r,c-1)||substr(r,e);
  r:=replace(r,'''series'',''top_skus''','''series''');
  r:=replace(r,'IF total=0 THEN RETURN result;',$sql$
  result:=jsonb_set(result,'{top_skus}',coalesce((
    SELECT jsonb_agg(to_jsonb(t) ORDER BY t.quantity DESC,t.amount DESC,t.code)
    FROM (
      SELECT s.code,s.name,s.quantity-coalesce(i.qty,0) quantity,s.amount-coalesce(i.refund,0) amount
      FROM jsonb_to_recordset(result->'top_skus') s(code text,name text,quantity numeric,amount numeric)
      LEFT JOIN (
        SELECT x.product_code,sum(x.quantity) qty,sum(x.amount) refund
        FROM jsonb_to_recordset(rows_data) x(product_code text,quantity numeric,amount numeric)
        WHERE lower(coalesce(p_filters->>'sales_mode','net'))<>'gross'
        GROUP BY x.product_code
      ) i ON i.product_code=s.code
      WHERE s.quantity>coalesce(i.qty,0)
      ORDER BY 3 DESC,4 DESC,1 LIMIT 10
    ) t
  ),'[]'::jsonb));
  IF total=0 THEN RETURN result;$sql$);
  EXECUTE r;
  EXECUTE d;
END $patch$;
INSERT INTO public.schema_migrations(version,description)
VALUES ('0160','Rank dashboard SKUs after scoped returns and omit nonpositive sales');
COMMIT;
