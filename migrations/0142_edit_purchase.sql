BEGIN;
SET LOCAL lock_timeout='3s';

-- A retry after a lost response can acknowledge the last edit without
-- posting it again. Existing purchases require no backfill.
ALTER TABLE public.purchases ADD COLUMN last_edit_hash text;

CREATE FUNCTION public.rpc_purchase_for_edit(p_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE actor public.profiles; result jsonb;
BEGIN
  actor := public.require_authenticated_profile();
  IF actor.role NOT IN ('admin','accounting') THEN
    RAISE EXCEPTION 'Chỉ quản trị và kế toán được sửa phiếu nhập.' USING ERRCODE='42501';
  END IF;
  SELECT (public.p4_purchase_response(p.id)->'purchase') || jsonb_build_object('version',p.updated_at)
    INTO result FROM public.purchases p
    WHERE p.id=p_id AND p.status='completed' AND p.source_report IS NULL;
  IF result IS NULL THEN RAISE EXCEPTION 'Phiếu không còn tồn tại hoặc không thể sửa.'; END IF;
  RETURN result;
END $$;

CREATE FUNCTION public.rpc_edit_purchase(p_id text, p_input jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
<<edit_values>>
DECLARE
  actor public.profiles;
  original public.purchases;
  posting public.supplier_debt_transactions;
  old_supplier text;
  new_supplier text := p_input->>'supplierId';
  new_date timestamptz := (p_input->>'purchaseDate')::timestamptz;
  expected_version timestamptz := (p_input->>'version')::timestamptz;
  edit_hash text;
  old_detail jsonb;
  result jsonb;
  lines jsonb := p_input->'items';
  line jsonb;
  next_number integer;
  subtotal numeric;
  vat_rate numeric := (p_input->>'vatRate')::numeric;
  discount_type text := p_input->>'discountType';
  timing text := p_input->>'discountTiming';
  discount_value numeric := (p_input->>'discountValue')::numeric;
  discount_base numeric;
  discount_amount numeric;
  vat numeric;
  total numeric;
  changes_imported_balance boolean;
BEGIN
  actor := public.require_authenticated_profile();
  IF actor.role NOT IN ('admin','accounting') THEN
    RAISE EXCEPTION 'Chỉ quản trị và kế toán được sửa phiếu nhập.' USING ERRCODE='42501';
  END IF;
  IF new_date IS NULL OR NOT isfinite(new_date) OR expected_version IS NULL OR new_supplier IS NULL THEN
    RAISE EXCEPTION 'Thiếu ngày mua, nhà cung cấp hoặc phiên bản phiếu.';
  END IF;
  IF p_input ?| ARRAY['paidAmount','paymentMethod','payments'] THEN
    RAISE EXCEPTION 'Sửa thanh toán tại phiếu chi tương ứng.';
  END IF;

  SELECT supplier_id INTO old_supplier FROM public.purchases WHERE id=p_id;
  -- Payments lock the supplier first. Lock both suppliers in stable order
  -- when moving an unpaid purchase. Cancellation can lock the purchase first.
  PERFORM id FROM public.suppliers WHERE id IN (old_supplier,new_supplier) ORDER BY id FOR UPDATE;
  BEGIN
    SELECT * INTO original FROM public.purchases WHERE id=p_id FOR UPDATE NOWAIT;
  EXCEPTION WHEN lock_not_available THEN
    RAISE EXCEPTION 'Phiếu đang được xử lý. Vui lòng thử lại.';
  END;
  IF original.id IS NULL OR original.status<>'completed' OR original.source_report IS NOT NULL THEN
    RAISE EXCEPTION 'Phiếu không còn tồn tại hoặc không thể sửa.';
  END IF;
  edit_hash := md5(actor.auth_user_id::text || ':' || p_input::text);
  IF original.last_edit_hash=edit_hash THEN
    result := public.p4_purchase_response(p_id) || public.p4_supplier_response(original.supplier_id);
    IF original.supplier_id<>(p_input->>'originalSupplierId') THEN
      result := result || jsonb_build_object('previousSupplier',public.p4_supplier_response(p_input->>'originalSupplierId')->'supplier');
    END IF;
    RETURN result || jsonb_build_object('already_recorded',true);
  END IF;
  IF original.updated_at<>expected_version OR original.supplier_id<>old_supplier
     OR original.supplier_id IS DISTINCT FROM (p_input->>'originalSupplierId') THEN
    RAISE EXCEPTION 'Phiếu đã thay đổi. Hãy đóng và mở lại phiếu để xem dữ liệu mới.';
  END IF;
  IF old_supplier<>new_supplier THEN
    IF EXISTS (SELECT 1 FROM public.purchase_payments WHERE purchase_id=p_id) THEN
      RAISE EXCEPTION 'Phiếu đã có lịch sử thanh toán, cần giữ nhà cung cấp trên chứng từ.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.suppliers WHERE id=new_supplier AND is_active) THEN
      RAISE EXCEPTION 'Nhà cung cấp mới không còn hoạt động.';
    END IF;
  END IF;

  IF jsonb_typeof(lines) IS DISTINCT FROM 'array' OR jsonb_array_length(lines) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'Phiếu nhập cần từ 1 đến 100 dòng hàng.';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(lines) l
      WHERE NULLIF(btrim(l->>'code'),'') IS NULL OR NULLIF(btrim(l->>'name'),'') IS NULL
         OR COALESCE(l->>'quantity','') !~ '^[0-9]+([.][0-9]+)?$'
         OR COALESCE(l->>'unitPrice','') !~ '^[0-9]+([.][0-9]+)?$'
         OR (l->>'quantity')::numeric<=0) THEN
    RAISE EXCEPTION 'Kiểm tra mã hàng, tên hàng, số lượng và đơn giá.';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(lines) l
      LEFT JOIN public.purchase_items i ON i.purchase_id=p_id AND i.id=l->>'id'
      WHERE l->>'id' IS NOT NULL GROUP BY l->>'id' HAVING count(*)>1 OR count(i.id)=0) THEN
    RAISE EXCEPTION 'Dòng hàng bị trùng hoặc không thuộc phiếu đang sửa.';
  END IF;
  IF COALESCE(p_input->>'vatRate','') !~ '^[0-9]{1,3}([.][0-9]{1,2})?$' OR vat_rate>100
     OR COALESCE(discount_type,'') NOT IN ('amount','percent') OR COALESCE(timing,'') NOT IN ('before_vat','after_vat')
     OR COALESCE(p_input->>'discountValue','') !~ '^[0-9]+([.][0-9]{1,2})?$'
     OR (discount_type='amount' AND discount_value<>round(discount_value))
     OR (discount_type='percent' AND discount_value>100) THEN
    RAISE EXCEPTION 'Mức VAT hoặc giảm giá không hợp lệ.';
  END IF;
  SELECT sum(round((l->>'quantity')::numeric * round((l->>'unitPrice')::numeric)))
    INTO subtotal FROM jsonb_array_elements(lines) l;
  vat := round(subtotal*vat_rate/100);
  discount_base := subtotal + CASE WHEN timing='after_vat' THEN vat ELSE 0 END;
  discount_amount := CASE WHEN discount_type='percent' THEN round(discount_base*discount_value/100) ELSE discount_value END;
  IF discount_amount>discount_base THEN RAISE EXCEPTION 'Giảm giá vượt giá trị được giảm.'; END IF;
  IF timing='before_vat' THEN vat := round((subtotal-discount_amount)*vat_rate/100); END IF;
  total := subtotal-discount_amount+vat;

  old_detail := public.p4_purchase_response(p_id)->'purchase';
  DELETE FROM public.purchase_items i WHERE i.purchase_id=p_id AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(lines) l WHERE l->>'id'=i.id);
  SELECT COALESCE(max(line_number),0) INTO next_number FROM public.purchase_items WHERE purchase_id=p_id;
  FOR line IN SELECT value FROM jsonb_array_elements(lines) LOOP
    IF line->>'id' IS NULL THEN next_number := next_number+1; END IF;
    INSERT INTO public.purchase_items AS i(id,purchase_id,line_number,item_code,item_name,unit,quantity,unit_price,line_total)
      VALUES (COALESCE(line->>'id','PIT-'||replace(gen_random_uuid()::text,'-','')),p_id,
        COALESCE((SELECT line_number FROM public.purchase_items WHERE id=line->>'id'),next_number),
        upper(btrim(line->>'code')),btrim(line->>'name'),COALESCE(btrim(line->>'unit'),''),
        (line->>'quantity')::numeric,round((line->>'unitPrice')::numeric),
        round((line->>'quantity')::numeric*round((line->>'unitPrice')::numeric)))
    ON CONFLICT (id) DO UPDATE SET item_code=EXCLUDED.item_code,item_name=EXCLUDED.item_name,
      unit=EXCLUDED.unit,quantity=EXCLUDED.quantity,unit_price=EXCLUDED.unit_price,line_total=EXCLUDED.line_total
    WHERE (i.item_code,i.item_name,i.unit,i.quantity,i.unit_price) IS DISTINCT FROM
          (EXCLUDED.item_code,EXCLUDED.item_name,EXCLUDED.unit,EXCLUDED.quantity,EXCLUDED.unit_price);
  END LOOP;

  UPDATE public.purchases SET supplier_id=new_supplier,purchase_date=new_date,
    invoice_number=NULLIF(btrim(p_input->>'invoiceNumber'),''),notes=COALESCE(p_input->>'notes',''),
    subtotal_amount=subtotal,vat_amount=vat,vat_rate=edit_values.vat_rate,
    discount_type=edit_values.discount_type,discount_timing=timing,discount_value=edit_values.discount_value,
    discount_amount=edit_values.discount_amount,total_amount=total,balance_due=greatest(0,total-paid_amount),
    updated_at=clock_timestamp(),updated_by=actor.auth_user_id::text,last_edit_hash=edit_hash WHERE id=p_id;

  IF (old_supplier,original.purchase_date,original.total_amount) IS DISTINCT FROM (new_supplier,new_date,total) THEN
    SELECT * INTO STRICT posting FROM public.supplier_debt_transactions
      WHERE purchase_id=p_id AND transaction_type='purchase' AND payment_id IS NULL AND reversal_of_id IS NULL FOR UPDATE;
    IF (posting.supplier_id,posting.transaction_date,posting.amount_change) IS DISTINCT FROM
       (old_supplier,original.purchase_date,original.total_amount) THEN
      RAISE EXCEPTION 'Bút toán gốc chưa khớp phiếu nhập. Cần đối chiếu công nợ trước khi sửa.';
    END IF;
    PERFORM public.p4_recompute_supplier(new_supplier);
    IF old_supplier<>new_supplier THEN PERFORM public.p4_recompute_supplier(old_supplier); END IF;
    UPDATE public.supplier_debt_transactions SET supplier_id=new_supplier,transaction_date=new_date,amount_change=total
      WHERE id=posting.id;
    -- Anchor affected balances to current debt, including the retained carry.
    -- Old backdated postings may have recorded their balance in entry order.
    -- A purchase precedes its initial payment when their timestamps tie.
    WITH balances AS (
      SELECT t.id, s.debt - COALESCE(sum(t.amount_change) OVER (
        PARTITION BY t.supplier_id ORDER BY t.transaction_date DESC,t.created_at DESC,
          (t.transaction_type<>'purchase') DESC,t.id DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
      ),0) AS balance,
        CASE WHEN t.supplier_id=new_supplier AND
          (t.transaction_date,t.created_at,t.transaction_type<>'purchase',t.id) >=
          (new_date,posting.created_at,false,posting.id) THEN total ELSE 0 END -
        CASE WHEN t.supplier_id=old_supplier AND
          (t.transaction_date,t.created_at,t.transaction_type<>'purchase',t.id) >=
          (posting.transaction_date,posting.created_at,false,posting.id) THEN posting.amount_change ELSE 0 END AS delta
      FROM public.supplier_debt_transactions t JOIN public.suppliers s ON s.id=t.supplier_id
      WHERE t.supplier_id IN (old_supplier,new_supplier) AND t.transaction_date>=least(new_date,posting.transaction_date)
    ), adjusted AS (
      UPDATE public.supplier_debt_transactions t SET balance_after=b.balance FROM balances b
        WHERE b.id=t.id AND (b.id=posting.id OR b.delta<>0) AND t.balance_after<>b.balance
        RETURNING t.source_report IS NOT NULL AS imported
    )
    SELECT bool_or(imported) INTO changes_imported_balance FROM adjusted;
    IF changes_imported_balance THEN
      RAISE EXCEPTION 'Thay đổi này làm lệch số dư trong báo cáo NCC đã nhập. Cần đối chiếu lại kỳ báo cáo.';
    END IF;
  END IF;
  result := public.p4_purchase_response(p_id) || public.p4_supplier_response(new_supplier);
  INSERT INTO public.audit_logs(table_name,action,record_id,old_data,new_data,performed_by)
    VALUES ('purchases','AMEND_PURCHASE',p_id,
      (old_detail-'payments') || jsonb_build_object('transaction_date',original.purchase_date,
        'supplier_id',old_supplier,'reference_id',original.invoice_number),
      ((result->'purchase')-'payments') || jsonb_build_object('transaction_date',new_date,
        'supplier_id',new_supplier,'reference_id',result->'purchase'->>'invoiceNumber'),actor.auth_user_id::text);
  IF old_supplier<>new_supplier THEN
    result := result || jsonb_build_object('previousSupplier',public.p4_supplier_response(old_supplier)->'supplier');
  END IF;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION public.rpc_purchase_for_edit(text),public.rpc_edit_purchase(text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_purchase_for_edit(text),public.rpc_edit_purchase(text,jsonb) TO authenticated;
INSERT INTO public.schema_migrations(version,description) VALUES ('0142','Edit native purchase vouchers and reconcile supplier debt in one transaction');
NOTIFY pgrst,'reload schema';
COMMIT;
