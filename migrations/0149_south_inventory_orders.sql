BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

-- An immutable cutover by insertion, not by the editable business date.
-- Existing invoices were included in the opening count. A new backdated sale
-- is still new. No order or balance is rewritten during this migration.
ALTER TABLE public.orders ADD COLUMN south_inventory_linked boolean NOT NULL DEFAULT false;
ALTER TABLE public.orders ALTER COLUMN south_inventory_linked SET DEFAULT true;

-- Preserve the original order reference when a monthly purge retires an invoice.
ALTER TABLE public.south_inventory_documents
  ADD COLUMN order_id text,
  DROP CONSTRAINT south_inventory_documents_source_check,
  ADD CONSTRAINT south_inventory_documents_origin CHECK (
    (source IN ('manual','excel') AND order_id IS NULL)
    OR (source='order' AND kind IN ('receipt','issue') AND order_id IS NOT NULL AND length(order_id)>0)
  );
CREATE INDEX south_inventory_order_history ON public.south_inventory_documents(order_id)
  WHERE order_id IS NOT NULL;

-- Only a confirmed sale may overdraw. Manual receipts may progressively
-- replenish a negative balance. Counts continue to require a nonnegative input.
ALTER TABLE public.south_inventory_products DROP CONSTRAINT south_inventory_products_quantity_check;
ALTER TABLE public.south_inventory_movements
  DROP CONSTRAINT south_inventory_movements_balance_before_check,
  DROP CONSTRAINT south_inventory_movements_balance_after_check;

-- Pure mapping from authoritative invoice code to the Excel pack codes. All
-- weights and group IDs come from the warehouse, never from the price list.
CREATE FUNCTION private.south_order_packs(sku text, colour text, selected_base text)
RETURNS text[] LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path=pg_catalog AS $map$
DECLARE
  code text := upper(btrim(sku));
  family text;
  size_code text;
  base text := nullif(upper(btrim(selected_base)),'');
BEGIN
  CASE code
    WHEN 'SIKA-01 A+B-BO' THEN RETURN ARRAY['SIKA-01 A+B L','SIKA-01 A+B B'];
    WHEN 'SIKA-01 A+B-LON' THEN RETURN ARRAY['SIKA-01 A+B L'];
    WHEN 'SIKA-01 A+B-BAO' THEN RETURN ARRAY['SIKA-01 A+B B'];
    WHEN 'B-H2-LON' THEN RETURN ARRAY['B-H2'];
    WHEN 'BG-01-BAO' THEN RETURN ARRAY['BG-01'];
    WHEN 'BN-BAO' THEN RETURN ARRAY['BN'];
    WHEN 'UV-11-HOP' THEN RETURN ARRAY['UV-11'];
    ELSE NULL;
  END CASE;
  -- The two black KT2 packages draw on the same shared KT2 group.
  code := regexp_replace(code,'^(NX-KT2-(THUNG|LON))ĐEN$','\1');
  family := regexp_replace(code,'-(THUNG|LON|HOP)$','');
  size_code := CASE split_part(code,'-',-1) WHEN 'THUNG' THEN 'T' WHEN 'LON' THEN 'L' WHEN 'HOP' THEN 'H' END;
  IF size_code IS NULL OR (size_code='H' AND family NOT IN ('NX-999','NX-B2')) THEN RETURN '{}'; END IF;
  IF family IN ('NT-Đ1','NX-Đ1','NT-Đ2','NX-Đ2','NX-KT3','NX-G1','NX-KT5','TT-G1','H2-1-1') THEN
    RETURN ARRAY[family||' '||size_code];
  END IF;
  IF family NOT IN ('NT-B2','NX-999','NX-B2','SM-G2','BM-H2','ĐN-H2','BM-H1','NT-899','NT-B1','NX-B1','NX-KT2','NX-KT1') THEN
    RETURN '{}';
  END IF;
  IF base IS NOT NULL AND base NOT IN ('P','T','D','A') THEN
    RAISE EXCEPTION 'Kho Miền Nam. Bây của mã % phải là P, T, D hoặc A.',sku;
  END IF;
  base := coalesce(base,(regexp_match(upper(btrim(colour)),'(^|[0-9[:space:]])([PTDA])([[:space:]]*[(.,].*)?$'))[2],'P');
  -- For these products P and T share both the balance and the factor.
  IF family IN ('BM-H1','NT-899','NT-B1','NX-B1','NX-KT2','NX-KT1') AND base NOT IN ('P','T') THEN
    base := 'P';
  END IF;
  RETURN ARRAY[family||' '||size_code||' ('||base||')'];
END $map$;
REVOKE ALL ON FUNCTION private.south_order_packs(text,text,text) FROM PUBLIC,anon,authenticated;

-- Carry an explicit warehouse choice through confirms, edits and undo. Leave
-- the original request fingerprint unchanged when no override was supplied.
DO $invoice$
DECLARE signature regprocedure; def text; anchor text; patched text;
BEGIN
  FOREACH signature IN ARRAY ARRAY['public.rpc_confirm_order(jsonb)'::regprocedure,
    'public.rpc_amend_order(text,jsonb,text)'::regprocedure]
  LOOP
    def:=replace(pg_get_functiondef(signature),chr(13),'');
    anchor:='canonical_items := canonical_items || jsonb_build_array(canonical_item);';
    IF array_length(string_to_array(def,anchor),1)<>2 THEN
      RAISE EXCEPTION '0149: unexpected order snapshot in %',signature;
    END IF;
    patched:=replace(def,anchor,$snap$
    IF product_row.brand='NANO10 MN' AND nullif(btrim(item->>'southBase'),'') IS NOT NULL THEN
      IF upper(btrim(item->>'southBase')) NOT IN ('P','T','D','A') THEN
        RAISE EXCEPTION 'Kho Miền Nam. Vui lòng chọn bây P, T, D hoặc A.';
      END IF;
      canonical_item := canonical_item || jsonb_build_object('southBase',upper(btrim(item->>'southBase')));
    END IF;
    $snap$||anchor);
    IF signature='public.rpc_confirm_order(jsonb)'::regprocedure THEN
      anchor:=$hash$'notes', COALESCE(value->>'notes', '')
    ) ORDER BY ordinality)$hash$;
      anchor:=replace(anchor,chr(13),'');
      IF array_length(string_to_array(patched,anchor),1)<>2 THEN
        RAISE EXCEPTION '0149: unexpected order fingerprint';
      END IF;
      patched:=replace(patched,anchor,$hash$'notes', COALESCE(value->>'notes', '')
    ) || CASE WHEN nullif(btrim(value->>'southBase'),'') IS NOT NULL
        THEN jsonb_build_object('southBase',upper(btrim(value->>'southBase')))
        ELSE '{}'::jsonb END ORDER BY ordinality)$hash$);
    END IF;
    EXECUTE patched;
  END LOOP;
END $invoice$;

-- Reuse the same validation, transaction lock, pack snapshots and audit trail
-- for cashiers and warehouse staff. Public entry points cannot forge a sale.
DO $posting$
DECLARE patch record; src text;
BEGIN
  FOR patch IN SELECT * FROM (VALUES
    ('public.rpc_south_inventory_post(jsonb)',
      $a$OR p_input->>'kind'='opening'$a$,
      $b$OR p_input->>'kind'='opening' OR p_input->>'source'='order'$b$),
    ('private.south_inventory_post_core(jsonb,uuid,text)',
      $a$v_source NOT IN ('manual','excel')$a$,
      $b$v_source NOT IN ('manual','excel','order')$b$),
    ('private.south_inventory_post_core(jsonb,uuid,text)',
      'kind, source, note, lines, created_at)',
      'kind, source, note, lines, created_at, order_id)'),
    ('private.south_inventory_post_core(jsonb,uuid,text)',
      'v_note, v_lines, posted_at)',
      $b$v_note, v_lines, posted_at, CASE WHEN v_source='order' THEN p_input->>'orderId' END)$b$),
    ('private.south_inventory_post_core(jsonb,uuid,text)',
      'IF updated < 0 THEN',
      $b$IF updated < 0 AND v_kind='issue' AND v_source<>'order' THEN$b$),
    ('public.rpc_south_inventory_window(jsonb)',
      $a$'outOfStock',count(*) FILTER (WHERE quantity=0)$a$,
      $b$'outOfStock',count(*) FILTER (WHERE quantity=0),'negativeGroups',count(*) FILTER (WHERE quantity<0)$b$),
    ('public.rpc_south_inventory_window(jsonb)',
      'AND (group_matches IS NULL OR m.code=ANY(group_matches))',
      $b$AND (group_matches IS NULL OR m.code=ANY(group_matches) OR strpos(lower(d.order_id),needle)>0)$b$),
    ('public.rpc_south_inventory_window(jsonb)',
      'd.actor_name AS actor',
      'd.actor_name AS actor, d.order_id AS "orderId"')
  ) AS t(signature,anchor,replacement)
  LOOP
    src:=pg_get_functiondef(patch.signature::regprocedure);
    IF array_length(string_to_array(src,patch.anchor),1)<>2 THEN
      RAISE EXCEPTION '0149: unexpected % definition for %',patch.signature,patch.anchor;
    END IF;
    EXECUTE replace(src,patch.anchor,patch.replacement);
  END LOOP;
END $posting$;

-- Reconcile final canonical quantities against *posted* packs for just this
-- invoice. Deferred order and return triggers may fire multiple times. An
-- unchanged order has an empty delta. Changes of base reverse the original
-- pack before consuming the replacement, even when the two weigh the same.
CREATE FUNCTION private.south_sync_order(p_id text) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $sync$
DECLARE
  sale public.orders%ROWTYPE;
  actor uuid := auth.uid();
  actor_name text;
  batches jsonb;
  batch jsonb;
  missing_pack text;
  bad_line boolean;
  reason text;
  posted boolean;
BEGIN
  IF public.p107_is_executing() THEN RETURN; END IF;
  SELECT * INTO sale FROM public.orders WHERE id=p_id;
  IF NOT FOUND OR NOT sale.south_inventory_linked THEN RETURN; END IF;
  SELECT EXISTS(SELECT 1 FROM public.south_inventory_documents WHERE order_id=p_id) INTO posted;
  IF NOT posted AND (sale.status IN ('draft','cancelled','canceled') OR NOT EXISTS(
     SELECT 1 FROM public.order_items i JOIN public.brands b ON b.id=i.brand_id
     WHERE i.order_id=p_id AND b.name='NANO10 MN'
     UNION ALL
     SELECT 1 FROM public.order_items i WHERE i.order_id=p_id AND i.brand_id IS NULL
       AND private.nano10_mn_product(coalesce(nullif(i.variant_id,''),i.product_id))
  )) THEN RETURN; END IF;

  -- Same lock and ordering as manual entries. Never read client-supplied kg.
  PERFORM pg_advisory_xact_lock(hashtextextended('sovie-south-inventory-post',0));
  WITH line_items AS (
    SELECT i.id,i.quantity AS sold,i.quantity-coalesce(i.returned_quantity,0) qty,
      coalesce(nullif(i.variant_code_snapshot,''),i.product_code_snapshot) sku,
      j.item,coalesce(nullif(i.variant_id,''),i.product_id) product
    FROM public.order_items i
    LEFT JOIN public.brands b ON b.id=i.brand_id
    LEFT JOIN jsonb_array_elements(sale.items) j(item) ON j.item->>'id'=i.id
    WHERE i.order_id=p_id AND sale.status NOT IN ('draft','cancelled','canceled')
      AND (b.name='NANO10 MN' OR (i.brand_id IS NULL AND
        private.nano10_mn_product(coalesce(nullif(i.variant_id,''),i.product_id))))
  ), required AS (
    SELECT pack.code,l.qty FROM line_items l
      CROSS JOIN LATERAL unnest(private.south_order_packs(
        l.sku,l.item->>'colorCode',l.item->>'southBase'
      )) pack(code)
    WHERE l.qty<>0
  ), prior AS (
    SELECT pack.value->>'code' code,
      (pack.value->>'quantity')::numeric * CASE WHEN d.kind='issue' THEN -1 ELSE 1 END qty
    FROM public.south_inventory_documents d
    JOIN public.south_inventory_movements m ON m.document_id=d.id
    CROSS JOIN LATERAL jsonb_array_elements(m.packs) pack
    WHERE d.order_id=p_id
  ), diff AS (
    SELECT code,sum(qty) qty FROM (
      SELECT * FROM required UNION ALL SELECT * FROM prior
    ) d GROUP BY code HAVING sum(qty)<>0
  ), mapped AS (
    SELECT d.code,d.qty,v.group_code,v.factor FROM diff d
    LEFT JOIN public.south_inventory_variants v ON v.code=d.code
  ), by_group AS (
    SELECT m.group_code,p.name,m.qty>0 AS issuing,
      sum(abs(m.qty)*m.factor) kg,
      jsonb_agg(jsonb_build_object('code',m.code,'quantity',abs(m.qty)) ORDER BY m.code) packs
    FROM mapped m JOIN public.south_inventory_products p ON p.code=m.group_code
    GROUP BY m.group_code,p.name,m.qty>0
  ), docs AS (
    SELECT issuing,jsonb_agg(jsonb_build_object('code',group_code,'unit','kg','name',name,
       'quantity',kg,'packs',packs) ORDER BY group_code) AS lines
    FROM by_group GROUP BY issuing
  )
  SELECT (SELECT min(code) FROM mapped WHERE group_code IS NULL),
    EXISTS(SELECT 1 FROM line_items WHERE qty<0 OR qty>sold OR sku IS NULL OR item IS NULL
      OR coalesce(item->>'variantId',item->>'productId') IS DISTINCT FROM product
      OR (item->>'quantity')::numeric IS DISTINCT FROM sold)
    OR EXISTS(SELECT 1 FROM mapped WHERE qty<>round(qty,4) OR qty*factor<>round(qty*factor,4)),
    jsonb_agg(jsonb_build_object('kind',CASE WHEN issuing THEN 'issue' ELSE 'receipt' END,
      'items',lines) ORDER BY issuing)
    INTO missing_pack,bad_line,batches FROM docs;
  IF missing_pack IS NOT NULL THEN
    RAISE EXCEPTION 'Kho Miền Nam. Chưa có hệ số quy đổi mã %. Nhờ kế toán kiểm tra danh mục.',missing_pack;
  END IF;
  IF bad_line THEN
    RAISE EXCEPTION 'Kho Miền Nam. Kiểm tra mã hàng, số lượng và khối lượng sau quy đổi (tối đa 4 chữ số thập phân).';
  END IF;
  IF batches IS NULL THEN RETURN; END IF;

  SELECT coalesce(nullif(btrim(p.display_name),''),p.username) INTO actor_name
    FROM public.profiles p WHERE p.auth_user_id=actor;
  IF actor IS NULL OR actor_name IS NULL THEN
    RAISE EXCEPTION 'Kho Miền Nam. Không xác định được người thực hiện đơn hàng.';
  END IF;
  FOR batch IN SELECT value FROM jsonb_array_elements(batches) LOOP
    reason:=CASE
      WHEN sale.status IN ('cancelled','canceled','draft') THEN 'Hoàn kho do hủy đơn'
      WHEN batch->>'kind'='receipt' THEN 'Hoàn kho theo đơn'
      WHEN posted THEN 'Xuất điều chỉnh theo đơn'
      ELSE 'Xuất bán' END;
    PERFORM private.south_inventory_post_core(batch||jsonb_build_object(
      'source','order','orderId',p_id,'requestKey',gen_random_uuid(),
      'note',left(reason||' '||p_id,240)),actor,actor_name);
  END LOOP;
END $sync$;
REVOKE ALL ON FUNCTION private.south_sync_order(text) FROM PUBLIC,anon,authenticated;

-- Both existing deferred paths (orders, changes in returned_quantity) converge
-- here. The southern warehouse is independent of northern activation or pause.
-- No new user-callable RPC or change to retention trigger fingerprints.
DO $install$
DECLARE src text; anchor text:='SELECT * INTO control FROM public.inventory_control WHERE id FOR UPDATE;';
BEGIN
  src:=pg_get_functiondef('private.inventory_sync_order(text)'::regprocedure);
  IF array_length(string_to_array(src,anchor),1)<>2 OR strpos(src,'private.nano10_mn_product')=0 THEN
    RAISE EXCEPTION '0149: unexpected order synchronization definition';
  END IF;
  EXECUTE replace(src,anchor,anchor||E'\n  PERFORM private.south_sync_order(p_order_id);');
END $install$;

INSERT INTO public.schema_migrations(version,description)
VALUES ('0149','Deduct NANO10 MN orders by southern Excel kg per pack and paint base, preserving printed quantities');
NOTIFY pgrst,'reload schema';
COMMIT;
