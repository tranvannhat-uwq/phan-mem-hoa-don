BEGIN;

-- Keep the same role, cursor, payload and egress controls as 0092.
-- Resolve labels in the list query, without reading the entire catalog.
CREATE OR REPLACE FUNCTION public.rpc_bom_window(p_filters jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE actor public.profiles; mode text; cursor_text text; query_text text; page_limit integer;
  rows_json jsonb; result jsonb; has_more boolean; charge bigint; detail_id uuid;
BEGIN
  actor:=private.inventory_require_manager();
  IF jsonb_typeof(p_filters)<>'object' OR octet_length(p_filters::text)>2048 THEN RAISE EXCEPTION 'Bộ lọc BOM không hợp lệ.'; END IF;
  mode:=COALESCE(p_filters->>'mode','items'); cursor_text:=NULLIF(p_filters->>'cursor','');
  query_text:=left(btrim(COALESCE(p_filters->>'query','')),80);
  page_limit:=COALESCE((p_filters->>'limit')::integer,15);
  IF page_limit NOT BETWEEN 1 AND 30 THEN RAISE EXCEPTION 'Mỗi trang BOM cần 1–30 dòng.'; END IF;
  IF NULLIF(p_filters->>'kind','') IS NOT NULL AND p_filters->>'kind' NOT IN ('raw','packaging','semi')
    THEN RAISE EXCEPTION 'Loại vật tư không hợp lệ.'; END IF;
  IF mode='items' THEN
    WITH candidates AS (SELECT i.id,i.code,i.name,i.kind,i.base_unit,i.purchase_unit,i.purchase_to_base,
      i.is_active,COALESCE(b.quantity,0) AS quantity FROM public.bom_items i
      LEFT JOIN public.bom_item_balances b ON b.item_id=i.id
      WHERE (cursor_text IS NULL OR i.code>cursor_text)
        AND (NULLIF(p_filters->>'kind','') IS NULL OR i.kind=p_filters->>'kind')
        AND (query_text='' OR lower(i.code||' '||i.name) LIKE '%'||lower(query_text)||'%')
      ORDER BY i.code LIMIT page_limit+1)
    SELECT COALESCE(jsonb_agg(to_jsonb(c) ORDER BY code),'[]'::jsonb) INTO rows_json FROM candidates c;
  ELSIF mode='skus' THEN
    WITH candidates AS (SELECT p.id,COALESCE(NULLIF(p.variant_code,''),p.code) AS code,p.name,p.brand,
      COALESCE(NULLIF(p.packaging_name,''),p.package_type) AS unit FROM public.products p
      WHERE p.is_active AND NOT p.is_legacy
        AND COALESCE(NULLIF(p.packaging_name,''),NULLIF(p.package_type,'')) IS NOT NULL
        AND (cursor_text IS NULL OR p.id>cursor_text)
        AND (query_text='' OR lower(concat_ws(' ',p.variant_code,p.code,p.name,p.brand)) LIKE '%'||lower(query_text)||'%')
      ORDER BY p.id LIMIT page_limit+1)
    SELECT COALESCE(jsonb_agg(to_jsonb(c) ORDER BY id),'[]'::jsonb) INTO rows_json FROM candidates c;
  ELSIF mode='recipes' THEN
    WITH candidates AS (SELECT v.id,v.output_kind,v.output_id,v.version,v.status,v.output_quantity,
      v.note,v.published_at,COALESCE(i.name,p.name,'') AS output_name,
      COALESCE(i.code,NULLIF(p.variant_code,''),p.code) AS output_code,p.brand,
      COALESCE(i.base_unit,NULLIF(p.packaging_name,''),p.package_type) AS unit
      FROM public.bom_versions v LEFT JOIN public.bom_items i ON v.output_kind='semi' AND i.id::text=v.output_id
      LEFT JOIN public.products p ON v.output_kind='sku' AND p.id=v.output_id
      WHERE (cursor_text IS NULL OR v.id::text>cursor_text)
        AND (NULLIF(p_filters->>'status','') IS NULL OR v.status=p_filters->>'status')
        AND (query_text='' OR lower(concat_ws(' ',v.output_id,i.code,i.name,p.variant_code,p.code,p.name,p.brand))
          LIKE '%'||lower(query_text)||'%')
      ORDER BY v.id LIMIT page_limit+1)
    SELECT COALESCE(jsonb_agg(to_jsonb(c) ORDER BY id),'[]'::jsonb) INTO rows_json FROM candidates c;
  ELSIF mode='runs' THEN
    WITH candidates AS (SELECT r.id,r.created_at,r.output_quantity,r.version_id,
      r.snapshot->>'outputKind' AS output_kind,r.snapshot->>'outputId' AS output_id,
      r.snapshot->>'version' AS version,COALESCE(i.name,p.name,'') AS output_name,
      COALESCE(i.code,NULLIF(p.variant_code,''),p.code) AS output_code,p.brand,
      COALESCE(i.base_unit,NULLIF(p.packaging_name,''),p.package_type) AS unit
      FROM public.bom_runs r
      LEFT JOIN public.bom_items i ON r.snapshot->>'outputKind'='semi' AND i.id::text=r.snapshot->>'outputId'
      LEFT JOIN public.products p ON r.snapshot->>'outputKind'='sku' AND p.id=r.snapshot->>'outputId'
      WHERE (cursor_text IS NULL OR (r.created_at,r.id)<
        (split_part(cursor_text,'|',1)::timestamptz,split_part(cursor_text,'|',2)::uuid))
        AND (query_text='' OR lower(concat_ws(' ',r.id,r.snapshot->>'outputId',i.code,i.name,p.variant_code,p.code,p.name,p.brand))
          LIKE '%'||lower(query_text)||'%')
      ORDER BY r.created_at DESC,r.id DESC LIMIT page_limit+1)
    SELECT COALESCE(jsonb_agg(to_jsonb(c) ORDER BY created_at DESC,id DESC),'[]'::jsonb) INTO rows_json FROM candidates c;
  ELSIF mode='detail' THEN
    detail_id:=(p_filters->>'id')::uuid;
    SELECT jsonb_build_array(jsonb_build_object('id',v.id,'outputKind',v.output_kind,
      'outputId',v.output_id,'outputQuantity',v.output_quantity,'version',v.version,'status',v.status,
      'note',v.note,'lines',COALESCE((SELECT jsonb_agg(jsonb_build_object('itemId',l.item_id,
      'code',i.code,'name',i.name,'kind',i.kind,'unit',i.base_unit,'quantity',l.quantity) ORDER BY i.code)
        FROM public.bom_lines l JOIN public.bom_items i ON i.id=l.item_id WHERE l.version_id=v.id),'[]'::jsonb)))
    INTO rows_json FROM public.bom_versions v WHERE v.id=detail_id;
    rows_json:=COALESCE(rows_json,'[]'::jsonb);
  ELSIF mode='runDetail' THEN
    detail_id:=(p_filters->>'id')::uuid;
    SELECT jsonb_build_array(jsonb_build_object('id',r.id,'createdAt',r.created_at,
      'quantity',r.output_quantity,'snapshot',r.snapshot)) INTO rows_json
      FROM public.bom_runs r WHERE r.id=detail_id;
    rows_json:=COALESCE(rows_json,'[]'::jsonb);
  ELSE RAISE EXCEPTION 'Chế độ BOM không hợp lệ.'; END IF;
  has_more:=jsonb_array_length(rows_json)>page_limit;
  IF has_more THEN rows_json:=rows_json-page_limit; END IF;
  result:=jsonb_build_object('rows',rows_json,'hasMore',has_more,'nextCursor',
    CASE WHEN has_more THEN CASE WHEN mode='runs' THEN
      (rows_json->(page_limit-1)->>'created_at')||'|'||(rows_json->(page_limit-1)->>'id')
      ELSE rows_json->(page_limit-1)->>CASE WHEN mode='items' THEN 'code' ELSE 'id' END END ELSE NULL END);
  WHILE octet_length(result::text)>32740 LOOP
    IF jsonb_array_length(rows_json)<=1 THEN RAISE EXCEPTION 'Một dòng BOM quá lớn.'; END IF;
    rows_json:=rows_json-(jsonb_array_length(rows_json)-1);
    result:=jsonb_set(result,'{rows}',rows_json);
    result:=jsonb_set(result,'{hasMore}','true'::jsonb);
    result:=jsonb_set(result,'{nextCursor}',to_jsonb(CASE WHEN mode='runs' THEN
      (rows_json->(jsonb_array_length(rows_json)-1)->>'created_at')||'|'||(rows_json->(jsonb_array_length(rows_json)-1)->>'id')
      ELSE rows_json->(jsonb_array_length(rows_json)-1)->>CASE WHEN mode='items' THEN 'code' ELSE 'id' END END));
  END LOOP;
  charge:=octet_length(result::text)*2+8192;
  PERFORM private.inventory_charge(charge);
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION public.rpc_bom_window(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_bom_window(jsonb) TO authenticated;
INSERT INTO public.schema_migrations(version, description)
VALUES ('0164', 'Search production by output code, name, brand and recipe status');
COMMIT;
