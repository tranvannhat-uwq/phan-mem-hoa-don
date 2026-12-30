BEGIN;

SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='20s';

-- Use the first movement of the complete document, not its position on a
-- filtered page. A receipt with several products has one searchable label.
CREATE INDEX IF NOT EXISTS inventory_movements_document_first_idx
  ON public.inventory_movements(document_id,id) WHERE document_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS sales_returns_inventory_document_idx
  ON public.sales_returns(inventory_document_id) WHERE inventory_document_id IS NOT NULL;

CREATE OR REPLACE FUNCTION private.inventory_window_v88(p_filters jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  summary jsonb; stock_scope text; movement_kind text; target_product text; selected_brand text;
  actor public.profiles; control public.inventory_control; mode text; rows_json jsonb; result jsonb;
  query_text text; cursor_text text; start_day date; end_day date; today date;
  cycle date; charge bigint; database_bytes bigint; module_bytes bigint; has_more boolean; page_limit integer;
BEGIN
  actor := private.inventory_require_manager();
  IF octet_length(p_filters::text) > 2048 OR jsonb_typeof(p_filters) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Bộ lọc kho không hợp lệ.'; END IF;
  SELECT * INTO control FROM public.inventory_control WHERE id FOR UPDATE;
  today := (now() AT TIME ZONE 'Asia/Bangkok')::date;
  cycle := (date_trunc('month', today) + interval '20 days')::date;
  IF cycle > today THEN cycle := (cycle - interval '1 month')::date; END IF;
  IF control.cycle_start IS DISTINCT FROM cycle THEN
    UPDATE public.inventory_control SET cycle_start = cycle, read_budget_used = 0 WHERE id;
    control.read_budget_used := 0;
  END IF;
  mode := COALESCE(p_filters->>'mode', 'stock');
  query_text := public.egress_fold_vietnamese(left(btrim(COALESCE(p_filters->>'query', '')), 80));
  cursor_text := NULLIF(p_filters->>'cursor', '');
  page_limit := COALESCE((p_filters->>'limit')::integer, 50);
  IF page_limit NOT BETWEEN 1 AND 50 THEN RAISE EXCEPTION 'Mỗi trang kho cần 1–50 dòng.'; END IF;
  target_product := nullif(p_filters->>'productId','');
  selected_brand := nullif(p_filters->>'brand','');
  IF mode = 'stock' THEN
    stock_scope := CASE WHEN p_filters->>'lowOnly'='true' THEN 'low' ELSE coalesce(p_filters->>'scope','all') END;
    IF stock_scope NOT IN ('all','recorded','automatic','low','unrecorded') THEN
      RAISE EXCEPTION 'Nhóm tồn kho không hợp lệ.';
    END IF;
    WITH catalog AS MATERIALIZED (
      SELECT p.id AS product_id, p.code, coalesce(nullif(p.variant_code,''),p.code) AS sku,
        p.name, coalesce(br.name,p.brand) AS brand, coalesce(nullif(p.packaging_name,''),p.package_type) AS unit,
        coalesce(br.name,p.brand,'')='NANO10 MN' AS southern,
        coalesce(b.quantity,0) AS quantity, coalesce(b.minimum_quantity,0) AS minimum_quantity,
        p.is_active, b.updated_at, b.product_id IS NOT NULL AS recorded,
        b.quantity <= b.minimum_quantity AS low,
        control.activated_at IS NOT NULL AND coalesce(br.name,p.brand,'')<>'NANO10 MN'
          AND (control.sync_mode='all' OR s.enabled_at IS NOT NULL) AS automatic
      FROM public.products p
      LEFT JOIN public.brands br ON br.id=p.brand_id
      LEFT JOIN public.inventory_balances b ON b.product_id=p.id
      LEFT JOIN public.inventory_product_sync s ON s.product_id=p.id
      WHERE NOT p.is_legacy AND (p.is_active OR b.product_id IS NOT NULL)
        AND coalesce(nullif(p.packaging_name,''),nullif(p.package_type,'')) IS NOT NULL
    ), candidates AS (
      SELECT product_id,left(sku,80) sku,left(name,100) name,left(brand,60) brand,left(unit,40) unit,
             quantity, minimum_quantity, is_active, updated_at, recorded, southern
      FROM catalog
      WHERE (cursor_text IS NULL OR product_id > cursor_text)
        AND (target_product IS NULL OR product_id=target_product)
        AND (selected_brand IS NULL OR brand=selected_brand)
        AND (query_text='' OR strpos(public.egress_fold_vietnamese(concat_ws(' ',sku,code,name,brand)),query_text)>0)
        AND CASE stock_scope WHEN 'recorded' THEN recorded WHEN 'unrecorded' THEN NOT recorded
              WHEN 'automatic' THEN automatic WHEN 'low' THEN low ELSE true END
      ORDER BY product_id LIMIT page_limit + 1
    )
    SELECT (SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY product_id),'[]'::jsonb) FROM candidates c),
      jsonb_build_object('all',count(*),'recorded',count(*) FILTER (WHERE recorded),
        'automatic',count(*) FILTER (WHERE automatic),'low',count(*) FILTER (WHERE low),
        'unrecorded',count(*) FILTER (WHERE NOT recorded))
    INTO rows_json,summary FROM catalog;
  ELSIF mode = 'movements' THEN
    start_day := coalesce(nullif(p_filters->>'start','')::date,today - 6);
    end_day := coalesce(nullif(p_filters->>'end','')::date,today);
    IF end_day < start_day OR end_day - start_day > 30 THEN RAISE EXCEPTION 'Lịch sử kho được xem tối đa 31 ngày mỗi lần.'; END IF;
    movement_kind := nullif(p_filters->>'kind','');
    IF movement_kind IS NOT NULL AND movement_kind NOT IN ('receipt','issue','count','sale','production') THEN
      RAISE EXCEPTION 'Loại biến động không hợp lệ.';
    END IF;
    WITH candidates AS (
      SELECT m.id, m.product_id, left(coalesce(nullif(p.variant_code,''),p.code),80) AS sku,
        left(p.name,100) AS name, left(p.brand,60) AS brand,
        left(coalesce(nullif(p.packaging_name,''),p.package_type),40) AS unit,
        m.delta, m.balance_after, m.kind, m.document_id, m.production_run_id,
        m.order_id, m.created_at, coalesce(d.note,'') AS note, ref.document_code
      FROM public.inventory_movements m JOIN public.products p ON p.id=m.product_id
      LEFT JOIN public.inventory_documents d ON d.id=m.document_id
      LEFT JOIN LATERAL (
        SELECT r.id FROM public.sales_returns r
        WHERE m.kind='receipt' AND r.inventory_document_id=d.id
        ORDER BY r.id LIMIT 1
      ) returned ON true
      CROSS JOIN LATERAL (
        SELECT CASE WHEN m.document_id IS NULL THEN m.id ELSE
          (SELECT first_move.id FROM public.inventory_movements first_move
           WHERE first_move.document_id=m.document_id ORDER BY first_move.id LIMIT 1)
        END::text AS seq
      ) doc
      CROSS JOIN LATERAL (
        SELECT coalesce(nullif(m.order_id,''),returned.id,
          CASE WHEN m.kind='issue' AND d.note ~ '^Hủy nhận hàng trả TR-[0-9]{8}-[0-9]+$'
            THEN substring(d.note from '(TR-[0-9]{8}-[0-9]+)$') END,
          CASE m.kind WHEN 'receipt' THEN 'NK-' WHEN 'issue' THEN 'XK-'
            WHEN 'count' THEN 'KK-' WHEN 'production' THEN 'SX-' ELSE 'GD-' END
            || lpad(doc.seq,greatest(6,length(doc.seq)),'0')
        ) AS document_code
      ) ref
      WHERE m.created_at >= (start_day::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
        AND m.created_at < ((end_day + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
        AND (cursor_text IS NULL OR m.id < cursor_text::bigint)
        AND (target_product IS NULL OR m.product_id=target_product)
        AND (movement_kind IS NULL OR m.kind=movement_kind)
        AND (query_text='' OR strpos(public.egress_fold_vietnamese(concat_ws(' ',p.variant_code,p.code,
            p.name,p.brand,m.order_id,m.document_id,m.production_run_id,d.note,ref.document_code)),query_text)>0)
      ORDER BY m.id DESC LIMIT page_limit + 1
    ) SELECT COALESCE(jsonb_agg(to_jsonb(c) ORDER BY id DESC), '[]'::jsonb) INTO rows_json FROM candidates c;
  ELSE RAISE EXCEPTION 'Chế độ xem kho không hợp lệ.';
  END IF;
  has_more := jsonb_array_length(rows_json) > page_limit;
  IF has_more THEN rows_json := rows_json - page_limit; END IF;
  SELECT sum(pg_catalog.pg_total_relation_size(t::regclass)) INTO module_bytes
  FROM unnest(ARRAY['public.inventory_control', 'public.inventory_balances', 'public.inventory_documents',
    'public.inventory_movements', 'public.inventory_order_positions']) AS t;
  database_bytes := pg_catalog.pg_database_size(current_database());
  result := jsonb_build_object('rows', rows_json, 'hasMore', has_more, 'summary', summary, 'today', today,
    'start', start_day, 'end', end_day,
    'nextCursor', CASE WHEN has_more THEN rows_json->(page_limit - 1)->>CASE WHEN mode = 'stock' THEN 'product_id' ELSE 'id' END ELSE NULL END,
    'control', jsonb_build_object('activatedAt', control.activated_at, 'warehouseName', control.warehouse_name),
    'usage', jsonb_build_object('cycleStart', cycle, 'budgetUsed', control.read_budget_used,
      'budgetLimit', control.read_budget_limit, 'databaseBytes', database_bytes, 'moduleBytes', module_bytes));
  -- Enforce a byte ceiling as well as a row ceiling, including long UTF-8
  -- names/notes. Preserve the last returned cursor rather than skipping rows.
  WHILE octet_length(result::text) > 32740 LOOP
    IF jsonb_array_length(rows_json) <= 1 THEN RAISE EXCEPTION 'Một dòng kho quá lớn để tải trong ngân sách Free.'; END IF;
    rows_json := rows_json - (jsonb_array_length(rows_json) - 1);
    result := jsonb_set(result, '{rows}', rows_json);
    result := jsonb_set(result, '{hasMore}', 'true'::jsonb);
    result := jsonb_set(result, '{nextCursor}', to_jsonb(rows_json->(jsonb_array_length(rows_json)-1)->>CASE WHEN mode = 'stock' THEN 'product_id' ELSE 'id' END));
  END LOOP;
  -- Conservative accounting: double UTF-8 JSON plus 8 KB for headers/envelope.
  -- This protects this module's estimated output; it is not Supabase telemetry.
  charge := octet_length(result::text) * 2 + 8192;
  PERFORM private.inventory_charge(charge);
  result := jsonb_set(result, '{usage,budgetUsed}', to_jsonb(control.read_budget_used + charge));
  RETURN result;
END $$;


REVOKE ALL ON FUNCTION private.inventory_window_v88(jsonb) FROM PUBLIC, anon, authenticated;
INSERT INTO public.schema_migrations(version, description)
VALUES ('0165','Search stock history by original order, return or short inventory document code');
COMMIT;
