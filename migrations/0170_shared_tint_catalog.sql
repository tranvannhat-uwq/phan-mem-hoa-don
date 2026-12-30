BEGIN;
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='30s';

DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.retention_control
      WHERE id AND expected_trigger_hash=public.p107_trigger_fingerprint()) THEN
    RAISE EXCEPTION '0170: retention trigger set changed';
  END IF;
END $guard$;

ALTER TABLE public.order_items ADD COLUMN tint_warehouse text
  CHECK (tint_warehouse IS NULL OR (tint_warehouse IN ('TN','MN') AND brand_id IS NOT DISTINCT FROM 'brand_tinhmau'));
ALTER TABLE public.south_inventory_products
  DROP CONSTRAINT south_inventory_products_unit_check,
  ADD COLUMN tint_opened_at timestamptz,
  ADD CONSTRAINT south_inventory_products_unit_check CHECK (
    (unit='kg' AND tint_opened_at IS NULL) OR (unit='lít' AND code LIKE '1300-%')
  );

-- Archive source identities, never rewrite posted invoices, supplier documents or price history.
DO $catalog$
DECLARE
  common_id text;
  sku record;
  key_id text;
  n integer := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.products WHERE code LIKE '1300-%' AND is_active) THEN RETURN; END IF;
  SELECT id INTO STRICT common_id FROM public.pricelists
    WHERE name='Bảng giá chung' AND is_active AND is_available_for_sales AND customer_id IS NULL AND customer_group_id IS NULL;
  LOCK TABLE public.products, public.price_list_items, public.inventory_balances IN SHARE ROW EXCLUSIVE MODE;
  IF (SELECT count(*) FROM public.products WHERE code LIKE '1300-%' AND is_active)<>84
    OR EXISTS (SELECT 1 FROM public.products p JOIN public.inventory_balances b ON b.product_id=p.id
      WHERE (p.code LIKE '1300-%' OR (p.code='B' AND p.brand_id='brand_muen0201b')) AND b.quantity<>0)
    OR EXISTS (SELECT 1 FROM public.south_inventory_variants WHERE code LIKE '1300-%')
    THEN RAISE EXCEPTION '0170: review source catalog and stock before consolidation'; END IF;

  INSERT INTO public.brands(id,name,company_id,company_name,logo_filename,hotline,cskh,email,address_main,address_factory)
    VALUES ('brand_tinhmau','Tinh màu',NULL,'','','','','','','');
  FOR sku IN
    SELECT max(p.code) FILTER (WHERE p.brand='NANO10 MB') code,min(p.name) name,
      max(p.purchase_price) buy,max(i.price) price
    FROM public.products p JOIN public.price_list_items i ON i.variant_id=p.id AND i.price_list_id=common_id
    WHERE p.code LIKE '1300-%' AND p.is_active AND p.package_type='Lít'
    GROUP BY replace(p.code,' ','')
    HAVING count(*)=6 AND count(DISTINCT p.brand)=6 AND count(DISTINCT i.price)=1 AND min(i.price)>0
      AND count(DISTINCT p.name)=1 AND bool_or(p.brand='NANO10 MB')
  LOOP
    key_id:='tint-'||substring(sku.code,6,4);
    INSERT INTO public.product_groups(id,base_code,product_name,brand_id,brand_name)
      VALUES ('pg-'||key_id,sku.code,sku.name,'brand_tinhmau','Tinh màu');
    INSERT INTO public.products(id,code,variant_code,base_code,product_group_id,name,brand,brand_id,
      package_type,packaging_name,unit_name,package_weight_unit,display_specification,
      weight_or_volume,package_weight,price,purchase_price,is_legacy,is_active)
      VALUES(key_id,sku.code,sku.code,sku.code,'pg-'||key_id,sku.name,'Tinh màu','brand_tinhmau',
        'Lít','Lít','Lít','Lít','Lít',1,1,sku.price,sku.buy,false,true);
    INSERT INTO public.price_list_items(id,product_id,variant_id,price_list_id,price)
      VALUES('price-'||key_id,key_id,key_id,common_id,sku.price);
    INSERT INTO public.south_inventory_products(code,name,unit,quantity,updated_at)
      VALUES (sku.code,sku.name,'lít',0,now());
    n:=n+1;
  END LOOP;
  IF n<>14 THEN RAISE EXCEPTION '0170: expected 14 matching groups with a unique common price, found %',n; END IF;
  -- Only the legacy paint copies and the single black-colour alias are retired.
  UPDATE public.products SET is_active=false,is_legacy=true,updated_at=now()
    WHERE is_active AND ((code LIKE '1300-%' AND brand_id IS DISTINCT FROM 'brand_tinhmau')
      OR (code='B' AND brand_id='brand_muen0201b' AND name='Màu Đen' AND package_type='Lít'));
END $catalog$;

-- Keep the original RPC signatures, grants, actor checks and idempotency rules.
DO $patch$
DECLARE
  change record;
  src text;
  active_signature text;
BEGIN
  -- SQL Editor may paste CRLF from Windows. Match both sides with LF,
  -- keeping the exact text check for any actual function changes.
  FOR change IN SELECT signature, replace(anchor,chr(13),'') AS anchor,
      replace(replacement,chr(13),'') AS replacement FROM (VALUES
    ('public.p40_resolve_sku_price_for_customer(text,text,text)',
      $old$  LOOP
    EXIT WHEN current_list_id$old$,
      $new$  IF EXISTS(SELECT 1 FROM public.products WHERE id=p_product_id AND brand_id='brand_tinhmau') THEN
    current_list_id:=canonical_list_id;
    fallback_used:=true;
  END IF;
  LOOP
    EXIT WHEN current_list_id$new$),
    ('public.p40_resolve_sku_price_for_customer(text,text,text)',
      $old$    SELECT list.parent_price_list_id$old$,
      $new$    IF current_list_id=canonical_list_id AND EXISTS (
      SELECT 1 FROM public.products WHERE id=p_product_id AND brand_id='brand_tinhmau'
    ) THEN EXIT; END IF;
    SELECT list.parent_price_list_id$new$),
    ('public.rpc_confirm_order(jsonb)',
      $old$    quantity := (item->>'quantity')::numeric;$old$,
      $new$    quantity := (item->>'quantity')::numeric;
    IF product_row.brand_id='brand_tinhmau' THEN
      IF coalesce(item->>'tintWarehouse','') NOT IN ('TN','MN') THEN
        RAISE EXCEPTION 'Tinh màu. Hãy chọn kho cho mã %.',product_row.code;
      END IF;
      IF quantity<>round(quantity,4) OR nullif(btrim(item->>'colorCode'),'') IS NOT NULL THEN
        RAISE EXCEPTION 'Tinh màu. Nhập số lít tối đa 4 chữ số thập phân và để trống mã pha màu.';
      END IF;
    END IF;$new$),
    ('public.rpc_confirm_order(jsonb)',
      $old$    IF manual_pricing THEN$old$,
      $new$    IF manual_pricing AND product_row.brand_id IS DISTINCT FROM 'brand_tinhmau' THEN$new$),
    ('public.rpc_confirm_order(jsonb)',
      $old$    gross_line := round(quantity * unit_price);$old$,
      $new$    IF product_row.brand_id='brand_tinhmau' AND coalesce(unit_price,0)<=0 THEN
      RAISE EXCEPTION 'Tinh màu. Hãy kiểm tra Bảng giá chung của mã %.',product_row.code;
    END IF;
    gross_line := round(quantity * unit_price);$new$),
    ('public.rpc_confirm_order(jsonb)',
      $old$    IF line_discount_value < 0$old$,
      $new$    IF product_row.brand_id='brand_tinhmau' AND line_discount_value<>0 THEN
      RAISE EXCEPTION 'Tinh màu. Mã % dùng giá chung, không áp dụng chiết khấu theo nhãn.',product_row.code;
    END IF;
    IF line_discount_value < 0$new$),
    ('public.rpc_confirm_order(jsonb)',
      $old$'priceListId', CASE WHEN manual_pricing THEN$old$,
      $new$'priceListId', CASE WHEN manual_pricing AND product_row.brand_id IS DISTINCT FROM 'brand_tinhmau' THEN$new$),
    ('public.rpc_confirm_order(jsonb)',
      $old$'priceListNameSnapshot', CASE WHEN manual_pricing THEN$old$,
      $new$'priceListNameSnapshot', CASE WHEN manual_pricing AND product_row.brand_id IS DISTINCT FROM 'brand_tinhmau' THEN$new$),
    ('public.rpc_confirm_order(jsonb)',
      $old$'priceSource', CASE WHEN manual_pricing THEN$old$,
      $new$'priceSource', CASE WHEN manual_pricing AND product_row.brand_id IS DISTINCT FROM 'brand_tinhmau' THEN$new$),
    ('public.rpc_confirm_order(jsonb)',
      $old$    IF product_row.brand='NANO10 MN' AND$old$,
      $new$    IF product_row.brand_id='brand_tinhmau' THEN
      canonical_item := canonical_item || jsonb_build_object('tintWarehouse',item->>'tintWarehouse');
    END IF;
    IF product_row.brand='NANO10 MN' AND$new$),
    ('public.rpc_confirm_order(jsonb)',
      $old$id, order_id, product_id, product_group_id, variant_id, brand_id,$old$,
      $new$id, order_id, product_id, product_group_id, variant_id, brand_id, tint_warehouse,$new$),
    ('public.rpc_confirm_order(jsonb)',
      $old$NULLIF(canonical_item->>'brandId', ''),$old$,
      $new$NULLIF(canonical_item->>'brandId', ''), canonical_item->>'tintWarehouse',$new$),
    ('public.rpc_confirm_order(jsonb)',
      $old$) || CASE WHEN nullif(btrim(value->>'southBase')$old$,
      $new$) || CASE WHEN value ? 'tintWarehouse' THEN jsonb_build_object('tintWarehouse',value->>'tintWarehouse')
      ELSE '{}'::jsonb END || CASE WHEN nullif(btrim(value->>'southBase')$new$),
    ('public.rpc_amend_order(text,jsonb,text)',
      $old$    quantity := (item->>'quantity')::numeric;$old$,
      $new$    quantity := (item->>'quantity')::numeric;
    IF product_row.brand_id='brand_tinhmau' THEN
      IF coalesce(item->>'tintWarehouse','') NOT IN ('TN','MN') THEN
        RAISE EXCEPTION 'Tinh màu. Hãy chọn kho cho mã %.',product_row.code;
      END IF;
      IF quantity<>round(quantity,4) OR nullif(btrim(item->>'colorCode'),'') IS NOT NULL THEN
        RAISE EXCEPTION 'Tinh màu. Nhập số lít tối đa 4 chữ số thập phân và để trống mã pha màu.';
      END IF;
    END IF;$new$),
    ('public.rpc_amend_order(text,jsonb,text)',
      $old$    IF manual_pricing THEN$old$,
      $new$    IF manual_pricing AND product_row.brand_id IS DISTINCT FROM 'brand_tinhmau' THEN$new$),
    ('public.rpc_amend_order(text,jsonb,text)',
      $old$    gross_line := round(quantity * unit_price);$old$,
      $new$    IF product_row.brand_id='brand_tinhmau' AND coalesce(unit_price,0)<=0 THEN
      RAISE EXCEPTION 'Tinh màu. Hãy kiểm tra Bảng giá chung của mã %.',product_row.code;
    END IF;
    gross_line := round(quantity * unit_price);$new$),
    ('public.rpc_amend_order(text,jsonb,text)',
      $old$    IF line_discount_value < 0$old$,
      $new$    IF product_row.brand_id='brand_tinhmau' AND line_discount_value<>0 THEN
      RAISE EXCEPTION 'Tinh màu. Mã % dùng giá chung, không áp dụng chiết khấu theo nhãn.',product_row.code;
    END IF;
    IF line_discount_value < 0$new$),
    ('public.rpc_amend_order(text,jsonb,text)',
      $old$'priceListId', CASE WHEN manual_pricing THEN$old$,
      $new$'priceListId', CASE WHEN manual_pricing AND product_row.brand_id IS DISTINCT FROM 'brand_tinhmau' THEN$new$),
    ('public.rpc_amend_order(text,jsonb,text)',
      $old$'priceListNameSnapshot', CASE WHEN manual_pricing THEN$old$,
      $new$'priceListNameSnapshot', CASE WHEN manual_pricing AND product_row.brand_id IS DISTINCT FROM 'brand_tinhmau' THEN$new$),
    ('public.rpc_amend_order(text,jsonb,text)',
      $old$'priceSource', CASE WHEN manual_pricing THEN$old$,
      $new$'priceSource', CASE WHEN manual_pricing AND product_row.brand_id IS DISTINCT FROM 'brand_tinhmau' THEN$new$),
    ('public.rpc_amend_order(text,jsonb,text)',
      $old$    IF product_row.brand='NANO10 MN' AND$old$,
      $new$    IF product_row.brand_id='brand_tinhmau' THEN
      canonical_item := canonical_item || jsonb_build_object('tintWarehouse',item->>'tintWarehouse');
    END IF;
    IF product_row.brand='NANO10 MN' AND$new$),
    ('public.rpc_amend_order(text,jsonb,text)',
      $old$id, order_id, product_id, product_group_id, variant_id, brand_id,$old$,
      $new$id, order_id, product_id, product_group_id, variant_id, brand_id, tint_warehouse,$new$),
    ('public.rpc_amend_order(text,jsonb,text)',
      $old$NULLIF(canonical_item->>'brandId', ''),$old$,
      $new$NULLIF(canonical_item->>'brandId', ''), canonical_item->>'tintWarehouse',$new$),
    ('private.check_order_brand()',
      $old$SELECT i.n, coalesce$old$,
      $new$SELECT i.n, i.item->>'tintWarehouse' AS warehouse, p.brand_id, p.is_legacy, coalesce$new$),
    ('private.check_order_brand()',
      $old$    IF line.key='' THEN$old$,
      $new$    IF line.brand_id='brand_tinhmau' THEN
      IF coalesce(line.warehouse,'') NOT IN ('TN','MN') THEN
        RAISE EXCEPTION 'Tinh màu. Hãy chọn kho cho mã %.',line.code;
      END IF;
      CONTINUE;
    ELSIF line.is_legacy AND line.code LIKE '1300-%' THEN
      RAISE EXCEPTION 'Tinh màu. Hãy chọn lại mã % trong nhãn Tinh màu.',line.code;
    END IF;
    IF line.key='' THEN$new$),
    ('public.rpc_egress_search_invoice_products(text,integer,text,text,text)',
      $old$OR p.brand_id = 'brand_festivanano'$old$,
      $new$OR p.brand_id IN ('brand_festivanano','brand_tinhmau')$new$),
    ('public.rpc_linked_return_context(text)',
      $old$'southBase',l.item->>'southBase'$old$,
      $new$'southBase',l.item->>'southBase','tintWarehouse',l.item->>'tintWarehouse',
    'tintTracked',l.item->>'tintWarehouse'='MN' AND EXISTS(
      SELECT 1 FROM public.south_inventory_products t WHERE t.code=l.sku AND t.unit='lít'
        AND t.tint_opened_at<=sale.confirmed_at)$new$),
    ('public.rpc_record_independent_return(jsonb)',
      $old$AND NOT is_legacy FOR SHARE;$old$,
      $new$AND NOT is_legacy FOR SHARE;
    IF product_row.brand_id='brand_tinhmau' THEN
      RAISE EXCEPTION 'Tinh màu. Hãy trả hàng trong Lịch sử đơn để hoàn đúng kho đã chọn.';
    END IF;$new$),
    ('private.inventory_apply_order_core(text)',
      $old$WHERE i.order_id = p_order_id$old$,
      $new$WHERE i.order_id = p_order_id AND i.tint_warehouse IS DISTINCT FROM 'MN'$new$),
    ('private.inventory_sync_order(text)',
      $old$WHERE i.order_id=p_order_id$old$,
      $new$WHERE i.order_id=p_order_id AND i.tint_warehouse IS DISTINCT FROM 'MN'$new$),
    ('public.rpc_inventory_count_product(jsonb)',
      $old$COALESCE(NULLIF(i.variant_id,''),i.product_id)=product$old$,
      $new$COALESCE(NULLIF(i.variant_id,''),i.product_id)=product AND i.tint_warehouse IS DISTINCT FROM 'MN'$new$),
    ('private.south_sync_order(text)',
      $old$i.order_id=p_id AND b.name='NANO10 MN'$old$,
      $new$i.order_id=p_id AND (b.name='NANO10 MN' OR i.tint_warehouse='MN')$new$),
    ('private.south_sync_order(text)',
      $old$SELECT i.id,i.quantity AS sold$old$,
      $new$SELECT i.id,i.tint_warehouse,i.quantity AS sold$new$),
    ('private.south_sync_order(text)',
      $old$AND (b.name='NANO10 MN' OR (i.brand_id$old$,
      $new$AND ((i.tint_warehouse='MN' AND EXISTS (
        SELECT 1 FROM public.south_inventory_products tint
        WHERE tint.code=coalesce(nullif(i.variant_code_snapshot,''),i.product_code_snapshot)
          AND tint.unit='lít' AND tint.tint_opened_at<=sale.confirmed_at
      )) OR b.name='NANO10 MN' OR (i.brand_id$new$),
    ('private.south_sync_order(text)',
      $old$unnest(private.south_order_packs($old$,
      $new$unnest(CASE WHEN l.tint_warehouse='MN' THEN ARRAY[l.sku] ELSE private.south_order_packs($new$),
    ('private.south_sync_order(text)',
      $old$)) pack(code)$old$,
      $new$) END) pack(code)$new$),
    ('private.south_sync_order(text)',
      $old$v.group_code,v.factor FROM diff d
    LEFT JOIN public.south_inventory_variants v ON v.code=d.code$old$,
      $new$coalesce(t.code,v.group_code) group_code,
      CASE WHEN t.code IS NOT NULL THEN 1 ELSE v.factor END factor FROM diff d
    LEFT JOIN public.south_inventory_variants v ON v.code=d.code
    LEFT JOIN public.south_inventory_products t ON t.code=d.code AND t.unit='lít'$new$),
    ('private.south_sync_order(text)',
      $old$m.group_code,p.name,m.qty$old$,
      $new$m.group_code,p.name,p.unit,m.qty$new$),
    ('private.south_sync_order(text)',
      $old$'unit','kg'$old$,
      $new$'unit',unit$new$),
    ('private.south_inventory_post_core(jsonb,uuid,text)',
      $old$item_unit <> 'kg'$old$,
      $new$item_unit NOT IN ('kg','lít')$new$),
    ('private.south_inventory_post_core(jsonb,uuid,text)',
      $old$và đơn vị tính kg.$old$,
      $new$và đơn vị tính kg hoặc lít.$new$),
    ('private.south_inventory_post_core(jsonb,uuid,text)',
      $old$    is_new := NOT FOUND;$old$,
      $new$    is_new := NOT FOUND;
    IF item_unit='lít' THEN
      IF is_new OR item ? 'variants' THEN RAISE EXCEPTION 'Tinh màu. Chỉ dùng mã lít đã có.'; END IF;
      IF product.tint_opened_at IS NULL AND v_kind<>'count' THEN
        RAISE EXCEPTION 'Tinh màu. Kiểm kê tồn đầu mã % trước khi nhập hoặc xuất.',sku;
      END IF;
    END IF;$new$),
    ('private.south_inventory_post_core(jsonb,uuid,text)',
      $old$updated_at = excluded.updated_at;$old$,
      $new$updated_at = excluded.updated_at,
      tint_opened_at = CASE WHEN item_unit='lít' AND v_kind='count'
        THEN coalesce(south_inventory_products.tint_opened_at,posted_at)
        ELSE south_inventory_products.tint_opened_at END;$new$),
    ('private.south_inventory_post_core(jsonb,uuid,text)',
      $old$CASE WHEN r.code=sku THEN 'kg'$old$,
      $new$CASE WHEN r.code=sku THEN item_unit$new$),
    ('public.rpc_south_inventory_window(jsonb)',
      $old$'totalKg',coalesce(sum(quantity),0)$old$,
      $new$'totalKg',coalesce(sum(quantity) FILTER (WHERE unit='kg'),0),
    'totalLitres',coalesce(sum(quantity) FILTER (WHERE unit='lít'),0),
    'unopened',count(*) FILTER (WHERE unit='lít' AND tint_opened_at IS NULL)$new$),
    ('public.rpc_south_inventory_window(jsonb)',
      $old$'outOfStock',count(*) FILTER (WHERE quantity=0)$old$,
      $new$'outOfStock',count(*) FILTER (WHERE quantity=0 AND (unit='kg' OR tint_opened_at IS NOT NULL))$new$),
    ('public.rpc_south_inventory_window(jsonb)',
      $old$AND CASE p_filters->>'stockStatus'$old$,
      $new$AND (p.unit='kg' OR p.tint_opened_at IS NOT NULL) AND CASE p_filters->>'stockStatus'$new$),
    ('public.rpc_south_inventory_window(jsonb)',
      $old$p.minimum_quantity AS "minimum"$old$,
      $new$p.minimum_quantity AS "minimum",
          (p.unit='kg' OR p.tint_opened_at IS NOT NULL) AS ready$new$)
  ) AS patches(signature,anchor,replacement)
  LOOP
    IF active_signature IS DISTINCT FROM change.signature THEN
      IF active_signature IS NOT NULL THEN EXECUTE src; END IF;
      active_signature:=change.signature;
      src:=replace(pg_get_functiondef(change.signature::regprocedure),chr(13),'');
    END IF;
    IF strpos(src,change.anchor)=0 THEN
      RAISE EXCEPTION '0170: unexpected function body % at %',change.signature,change.anchor;
    END IF;
    src:=replace(src,change.anchor,change.replacement);
  END LOOP;
  EXECUTE src;
END $patch$;
UPDATE public.retention_control SET expected_trigger_hash=public.p107_trigger_fingerprint() WHERE id;
INSERT INTO public.schema_migrations(version,description)
VALUES ('0170','Shared tint SKUs, common pricing and explicit warehouse with per-code southern opening in litres');
NOTIFY pgrst, 'reload schema';
COMMIT;
