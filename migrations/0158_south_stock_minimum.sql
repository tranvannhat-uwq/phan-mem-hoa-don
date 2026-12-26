BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='15s';

-- A threshold belongs to the kg balance shared by all pack sizes.
ALTER TABLE public.south_inventory_products ADD COLUMN minimum_quantity numeric(18,4)
  NOT NULL DEFAULT 0 CHECK (minimum_quantity BETWEEN 0 AND 100000000);

-- Initial setting for existing groups only. Newly created groups start unconfigured.
UPDATE public.south_inventory_products SET minimum_quantity=100;

CREATE FUNCTION public.rpc_south_set_minimums(p_items jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $save$
DECLARE
  actor public.profiles%ROWTYPE;
  item jsonb;
  target numeric;
  n integer;
BEGIN
  actor:=public.require_authenticated_profile();
  IF actor.role IS NULL OR actor.role NOT IN ('admin','accounting') THEN
    RAISE EXCEPTION 'Bạn không có quyền đặt mức tồn tối thiểu.' USING ERRCODE='42501';
  END IF;
  PERFORM public.p107_assert_epoch();
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR octet_length(p_items::text)>1000000 THEN
    RAISE EXCEPTION 'Danh sách mức tồn không hợp lệ.';
  END IF;
  n:=jsonb_array_length(p_items);
  IF n NOT BETWEEN 1 AND 2000 OR n<>(SELECT count(DISTINCT value->>'code') FROM jsonb_array_elements(p_items)) THEN
    RAISE EXCEPTION 'Chọn từ 1 đến 2.000 nhóm hàng, không trùng mã.';
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(p_items) ORDER BY value->>'code' LOOP
    IF jsonb_typeof(item->'code') IS DISTINCT FROM 'string'
      OR jsonb_typeof(item->'minimum') IS DISTINCT FROM 'number'
      OR jsonb_typeof(item->'expected') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'Thiếu mã nhóm hoặc mức tồn tối thiểu.';
    END IF;
    target:=(item->>'minimum')::numeric;
    IF target NOT BETWEEN 0 AND 100000000 OR round(target,4)<>target THEN
      RAISE EXCEPTION 'Mức tối thiểu phải từ 0 đến 100.000.000 kg, tối đa 4 chữ số thập phân.';
    END IF;
    -- Only touch configuration. Do not change the balance, posting time or ledger.
    UPDATE public.south_inventory_products SET minimum_quantity=target
    WHERE code=item->>'code' AND minimum_quantity=(item->>'expected')::numeric;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Nhóm % đã thay đổi. Hãy đóng cửa sổ và mở lại để xem mức mới.',item->>'code';
    END IF;
  END LOOP;
  RETURN jsonb_build_object('saved',n);
END $save$;
REVOKE ALL ON FUNCTION public.rpc_south_set_minimums(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_south_set_minimums(jsonb) TO authenticated;

-- Preserve the view-only sales guard. Intersect with the search BEFORE counting and paging.
DO $install$
DECLARE src text; patch record;
BEGIN
  src:=replace(pg_get_functiondef('public.rpc_south_inventory_window(jsonb)'::regprocedure),chr(13),'');
  IF strpos(src,'actor.can_view_south_inventory')=0 THEN RAISE EXCEPTION '0158: missing read guard'; END IF;
  FOR patch IN SELECT * FROM (VALUES
    ($a$'negativeGroups',count(*) FILTER (WHERE quantity<0)$a$,
     $b$'negativeGroups',count(*) FILTER (WHERE quantity<0),
    'lowStock',count(*) FILTER (WHERE quantity>0 AND quantity<=minimum_quantity),
    'configured',count(*) FILTER (WHERE minimum_quantity>0)$b$),
    ($a$IF v_mode = 'preview' THEN$a$,
     $b$IF v_mode='stock' AND coalesce(p_filters->>'stockStatus','all')<>'all' THEN
    SELECT ARRAY(
      SELECT p.code FROM public.south_inventory_products p
      WHERE (group_matches IS NULL OR p.code=ANY(group_matches))
        AND CASE p_filters->>'stockStatus'
          WHEN 'low' THEN p.quantity>0 AND p.quantity<=p.minimum_quantity
          WHEN 'empty' THEN p.quantity=0
          WHEN 'negative' THEN p.quantity<0
          WHEN 'attention' THEN p.quantity<=p.minimum_quantity
          ELSE false END
    ) INTO group_matches;
  END IF;
  IF v_mode = 'preview' THEN$b$),
    ('p.code,p.name,p.unit,p.quantity,p.updated_at AS "updatedAt"',
     'p.code,p.name,p.unit,p.quantity,p.minimum_quantity AS "minimum",p.updated_at AS "updatedAt"')
  ) AS t(anchor,replacement) LOOP
    IF array_length(string_to_array(src,patch.anchor),1)<>2 THEN RAISE EXCEPTION '0158: unexpected stock query'; END IF;
    src:=replace(src,patch.anchor,patch.replacement);
  END LOOP;
  EXECUTE src;
END $install$;
INSERT INTO public.schema_migrations(version,description)
VALUES ('0158','Per-group southern stock minimums and paged low stock alerts');
NOTIFY pgrst,'reload schema';
COMMIT;
