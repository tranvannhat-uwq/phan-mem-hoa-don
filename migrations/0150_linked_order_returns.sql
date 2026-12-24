BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';

-- Old sales were counted in the warehouse opening. Never reissue them or
-- import past receipts. Only newly accepted returns can increase that stock.
ALTER TABLE public.sales_returns ADD COLUMN south_receipt_enabled boolean NOT NULL DEFAULT false;
CREATE INDEX sales_returns_south_receipts ON public.sales_returns(sale_id)
  WHERE south_receipt_enabled;

-- Keep 0149's single reconciliation path, including its locks and deferred
-- triggers. Positive required quantities issue packs, negative ones receive
-- packs. Comparing with the posted packs makes retries and voids reversible.
DO $install$
DECLARE
  src text := pg_get_functiondef('private.south_sync_order(text)'::regprocedure);
  patch record;
BEGIN
  FOR patch IN SELECT * FROM (VALUES
    ('IF NOT FOUND OR NOT sale.south_inventory_linked THEN RETURN; END IF;',
     $new$IF NOT FOUND THEN RETURN; END IF;
  IF NOT sale.south_inventory_linked AND NOT EXISTS (
    SELECT 1 FROM public.sales_returns WHERE sale_id=p_id AND south_receipt_enabled
  ) THEN RETURN; END IF;$new$),
    ('i.quantity-coalesce(i.returned_quantity,0) qty,',
     $new$CASE WHEN sale.south_inventory_linked THEN i.quantity-coalesce(i.returned_quantity,0)
        ELSE coalesce((
          SELECT sum(ri.quantity) FROM public.sales_returns r
          JOIN public.sales_return_items ri ON ri.return_id=r.id
          WHERE r.sale_id=p_id AND r.south_receipt_enabled AND r.status='completed'
            AND ri.sale_item_id=i.id
        ),0) END qty,$new$),
    ('SELECT pack.code,l.qty FROM line_items l',
     'SELECT pack.code,CASE WHEN sale.south_inventory_linked THEN l.qty ELSE -l.qty END qty FROM line_items l')
  ) AS edits(anchor,replacement) LOOP
    IF array_length(string_to_array(src,patch.anchor),1)<>2 THEN
      RAISE EXCEPTION '0150: unexpected southern inventory reconciliation function';
    END IF;
    src:=replace(src,patch.anchor,patch.replacement);
  END LOOP;
  EXECUTE src;
END $install$;

CREATE FUNCTION public.rpc_linked_return_context(p_order_id text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $context$
DECLARE
  actor public.profiles%ROWTYPE := public.require_authenticated_profile();
  sale public.orders%ROWTYPE;
  current_debt numeric;
  lines jsonb;
  receipts jsonb;
  result jsonb;
BEGIN
  IF actor.role IS NULL OR actor.role NOT IN ('admin','accounting') THEN
    RAISE EXCEPTION 'Trả hàng. Chỉ quản trị viên và kế toán được xử lý trả hàng.' USING ERRCODE='42501';
  END IF;
  SELECT * INTO sale FROM public.orders WHERE id=p_order_id;
  IF NOT FOUND OR sale.status NOT IN ('settled','partially_returned','returned') THEN
    RAISE EXCEPTION 'Trả hàng. Không tìm thấy đơn đã chốt hoặc đơn đã bị hủy. Vui lòng tải lại lịch sử đơn.';
  END IF;
  IF sale.customer_id IS NOT NULL THEN
    SELECT coalesce(c.debt,0) INTO current_debt FROM public.customers c
      WHERE c.id=sale.customer_id AND c.deleted_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'Trả hàng. Không tìm thấy khách hàng của đơn gốc.'; END IF;
  END IF;

  WITH original AS (
    SELECT i.id,i.quantity,i.returned_quantity,i.unit_price,i.product_name_snapshot,
      coalesce(nullif(i.variant_id,''),i.product_id) variant,
      coalesce(nullif(i.variant_code_snapshot,''),i.product_code_snapshot) sku,
      coalesce(nullif(i.specification_snapshot,''),i.unit_snapshot) spec,
      CASE WHEN i.brand_id IS NULL AND private.nano10_mn_product(coalesce(nullif(i.variant_id,''),i.product_id))
        THEN 'NANO10 MN' ELSE b.name END brand,
      j.item,j.idx
    FROM public.order_items i
    LEFT JOIN public.brands b ON b.id=i.brand_id
    LEFT JOIN jsonb_array_elements(sale.items) WITH ORDINALITY j(item,idx) ON j.item->>'id'=i.id
    WHERE i.order_id=p_order_id
  )
  SELECT jsonb_agg(jsonb_build_object(
    'id',l.id,'variantId',l.variant,'code',l.sku,'name',l.product_name_snapshot,'brand',l.brand,
    'colorCode',l.item->>'colorCode','southBase',l.item->>'southBase','specification',l.spec,
    'quantity',l.quantity,'returnedQuantity',coalesce(l.returned_quantity,0),'unitPrice',l.unit_price,
    'packs',CASE WHEN l.brand='NANO10 MN' THEN coalesce((
      SELECT jsonb_agg(jsonb_build_object('code',k.code,'factor',v.factor,
        'groupCode',p.code,'groupName',p.name) ORDER BY k.idx)
      FROM unnest(private.south_order_packs(l.sku,l.item->>'colorCode',l.item->>'southBase'))
        WITH ORDINALITY k(code,idx)
      LEFT JOIN public.south_inventory_variants v ON v.code=k.code
      LEFT JOIN public.south_inventory_products p ON p.code=v.group_code
    ),'[]'::jsonb) ELSE '[]'::jsonb END
  ) ORDER BY l.idx,l.id) INTO lines FROM original l;

  SELECT coalesce(jsonb_agg(public.p3_sales_return_response(r.id)->'return'
      ORDER BY r.created_at DESC,r.id DESC),'[]'::jsonb) INTO receipts
    FROM public.sales_returns r WHERE r.sale_id=sale.id AND r.source_kind='order';
  result:=jsonb_build_object('id',sale.id,'status',sale.status,'customerId',sale.customer_id,
    'customerName',sale.customer_name,'debt',current_debt,'totalPayable',sale.total_payable,
    'totalDiscount',greatest(sale.total_discount,sale.discount_amount,0),
    'returnedAmount',coalesce(sale.returned_amount,0),'southLinked',sale.south_inventory_linked,
    'items',coalesce(lines,'[]'::jsonb),'returns',receipts);
  RETURN result||jsonb_build_object('revision',md5(result::text));
END $context$;
REVOKE ALL ON FUNCTION public.rpc_linked_return_context(text) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.rpc_linked_return_context(text) TO authenticated;

CREATE FUNCTION public.rpc_submit_linked_return(p_input jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $submit$
DECLARE
  actor public.profiles%ROWTYPE := public.require_authenticated_profile();
  target_id text := nullif(btrim(p_input->>'orderId'),'');
  request_key text := nullif(btrim(p_input->>'idempotencyKey'),'');
  sale public.orders%ROWTYPE;
  current_view jsonb;
  result jsonb;
BEGIN
  IF actor.role IS NULL OR actor.role NOT IN ('admin','accounting') THEN
    RAISE EXCEPTION 'Trả hàng. Chỉ quản trị viên và kế toán được xử lý trả hàng.' USING ERRCODE='42501';
  END IF;
  IF target_id IS NULL OR request_key IS NULL OR length(request_key) NOT BETWEEN 8 AND 128
    OR jsonb_typeof(p_input->'expectedTotal') IS DISTINCT FROM 'number'
    OR jsonb_typeof(p_input->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Trả hàng. Thiếu thông tin xác nhận. Vui lòng mở lại đơn.';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_input->'items') x
    WHERE jsonb_typeof(x->'quantity') IS DISTINCT FROM 'number'
       OR (x->>'quantity')::numeric <> round((x->>'quantity')::numeric,6)
       OR coalesce((x->>'deductionPercent')::numeric,0) <> round((x->>'deductionPercent')::numeric,4)
  ) THEN RAISE EXCEPTION 'Trả hàng. Số lượng hoặc khấu trừ có quá nhiều chữ số thập phân.'; END IF;

  -- A retry after a lost response must reach the original fingerprint check
  -- even though that successful write already changed the revision.
  PERFORM pg_advisory_xact_lock(hashtextextended(actor.auth_user_id::text||':'||request_key,0));
  IF NOT EXISTS (SELECT 1 FROM public.sales_returns
                 WHERE created_by=actor.auth_user_id::text AND idempotency_key=request_key) THEN
    SELECT * INTO STRICT sale FROM public.orders WHERE id=target_id FOR UPDATE;
    IF sale.customer_id IS NOT NULL THEN
      PERFORM 1 FROM public.customers WHERE id=sale.customer_id FOR UPDATE;
    END IF;
    current_view:=public.rpc_linked_return_context(target_id);
    IF current_view->>'revision' IS DISTINCT FROM p_input->>'revision' THEN
      RAISE EXCEPTION 'Trả hàng. Đơn, công nợ hoặc định mức đã thay đổi. Vui lòng mở lại đơn để kiểm tra.';
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.order_items i WHERE i.order_id=target_id
        AND coalesce(i.returned_quantity,0) <> coalesce((
          SELECT sum(ri.quantity) FROM public.sales_return_items ri
          JOIN public.sales_returns r ON r.id=ri.return_id
          WHERE r.sale_id=target_id AND ri.sale_item_id=i.id AND r.status NOT IN ('cancelled','canceled')
        ),0)
    ) THEN
      RAISE EXCEPTION 'Trả hàng. Số lượng đã trả không khớp với các phiếu của đơn. Vui lòng đối soát trước khi tiếp tục.';
    END IF;
  END IF;
  -- Core calculates quantities, prices, signed credit and commission from
  -- canonical order rows. No balance, base, factor or price comes from the UI.
  result:=public.rpc_record_sales_return_credit(p_input);
  IF (result->>'total_refund')::numeric IS DISTINCT FROM (p_input->>'expectedTotal')::numeric
     OR (result->>'cash_refund')::numeric IS DISTINCT FROM 0::numeric
     OR (result->>'debt_reduction')::numeric IS DISTINCT FROM (result->>'total_refund')::numeric THEN
    RAISE EXCEPTION 'Trả hàng. Số tiền giảm công nợ không khớp. Chưa ghi phiếu, vui lòng mở lại đơn.';
  END IF;
  IF NOT (result->>'already_recorded')::boolean THEN
    UPDATE public.sales_returns SET seal_confirmed=true,
      south_receipt_enabled=NOT sale.south_inventory_linked AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(current_view->'items') l
        JOIN public.sales_return_items ri ON ri.sale_item_id=l->>'id'
        WHERE ri.return_id=result->>'return_id' AND jsonb_array_length(l->'packs')>0
      )
    WHERE id=result->>'return_id';
    result:=public.p3_sales_return_response(result->>'return_id')||jsonb_build_object('already_recorded',false);
  END IF;
  RETURN result;
END $submit$;
REVOKE ALL ON FUNCTION public.rpc_submit_linked_return(jsonb) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.rpc_submit_linked_return(jsonb) TO authenticated;

INSERT INTO public.schema_migrations(version,description)
VALUES ('0150','Accounting returns from invoice history, checked credit and southern pack receipts for earlier sales');
NOTIFY pgrst,'reload schema';
COMMIT;
