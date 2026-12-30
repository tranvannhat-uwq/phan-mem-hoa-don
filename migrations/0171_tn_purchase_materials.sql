BEGIN;
SET LOCAL lock_timeout='4s';
SET LOCAL statement_timeout='45s';

-- Synchronize by purchase, once the complete set of lines has been written.
-- The inventory ledger is the source for earlier postings, not the editable
-- purchase and not the current stock (which includes counts and production).
DO $guard$
BEGIN
  PERFORM 1 FROM public.retention_control WHERE id
    AND expected_trigger_hash=public.p107_trigger_fingerprint() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '0171: kiểm tra cấu hình chốt kỳ trước khi tiếp tục.'; END IF;
END $guard$;
LOCK TABLE public.purchases,public.purchase_items IN SHARE ROW EXCLUSIVE MODE;

CREATE INDEX bom_documents_purchase_idx ON public.bom_item_documents
  ((request->>'purchaseId'),item_id) WHERE request->>'source'='tn_purchase';

CREATE FUNCTION private.tn_sync_purchase(p_id text,p_actor uuid,p_recover boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE
  bill public.purchases;
  entry record;
  mat public.bom_items;
  target jsonb:='{}';
  amount numeric;
  u text;
  k text;
  doc uuid;
  req uuid;
  stock numeric;
  changed boolean:=false;
BEGIN
  SELECT * INTO bill FROM public.purchases WHERE id=p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF p_actor IS NULL THEN RAISE EXCEPTION 'Thiếu người ghi nhận phiếu kho.'; END IF;
  PERFORM 1 FROM public.inventory_control WHERE id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Không tìm thấy cấu hình kho.'; END IF;
  IF bill.status='completed' THEN
    FOR entry IN SELECT * FROM public.purchase_items WHERE purchase_id=p_id ORDER BY line_number LOOP
      SELECT * INTO mat FROM public.bom_items m
        WHERE lower(btrim(m.code))=lower(btrim(entry.item_code)) AND m.removed_at IS NULL AND m.kind='raw';
      IF NOT FOUND THEN
        IF EXISTS (SELECT 1 FROM public.bom_item_documents d
            WHERE d.request->>'source'='tn_purchase' AND d.request->>'purchaseId'=bill.id
              AND lower(d.request->>'materialCode')=lower(btrim(entry.item_code))
              AND NOT EXISTS (SELECT 1 FROM public.bom_items m WHERE m.id=d.item_id
                AND lower(btrim(m.code))=lower(btrim(entry.item_code)) AND m.removed_at IS NULL)) THEN
          RAISE EXCEPTION 'Mã % đã đổi hoặc bị xóa. Hãy đối chiếu lại mã nguyên liệu trên phiếu.',entry.item_code;
        END IF;
        -- A new manual purchase in kg, or a new standard NL code, may be its
        -- first occurrence. Never classify sale SKUs, VAT, shells or tint as raw.
        IF p_recover OR NOT (lower(btrim(entry.unit))='kg' OR upper(btrim(entry.item_code)) ~ '^NL[0-9]+$')
          OR public.egress_normalize_catalog_text(entry.item_code) ~ '^(vo|vat|1300|tinh mau|am chen)( |$)'
          OR public.egress_normalize_catalog_text(entry.item_name) ~ '^(vo|vat|tinh mau|am chen)( |$)'
          OR EXISTS(SELECT 1 FROM public.products s WHERE lower(btrim(entry.item_code))
                    IN (lower(btrim(s.code)),lower(btrim(s.variant_code))))
          OR EXISTS(SELECT 1 FROM public.bom_items m WHERE m.removed_at IS NULL
                    AND lower(btrim(m.code))=lower(btrim(entry.item_code))) THEN CONTINUE;
        END IF;
        IF length(btrim(entry.item_code)) NOT BETWEEN 1 AND 60 OR length(btrim(entry.item_name)) NOT BETWEEN 1 AND 120
           OR length(btrim(entry.unit)) NOT BETWEEN 1 AND 24 THEN
          RAISE EXCEPTION 'Kiểm tra mã, tên và đơn vị nguyên liệu % trước khi mua.',entry.item_code;
        END IF;
        INSERT INTO public.bom_items(code,name,kind,base_unit,purchase_unit)
          VALUES(btrim(entry.item_code),btrim(entry.item_name),'raw',lower(btrim(entry.unit)),lower(btrim(entry.unit)))
          RETURNING * INTO mat;
      END IF;
      IF EXISTS (SELECT 1 FROM public.products s WHERE s.is_active AND NOT s.is_legacy
                 AND lower(btrim(entry.item_code)) IN (lower(btrim(s.code)),lower(btrim(s.variant_code)))) THEN
        RAISE EXCEPTION 'Mã % trùng giữa nguyên liệu và sản phẩm. Hãy đối chiếu mã trước khi mua.',mat.code;
      END IF;
      IF NOT mat.is_active THEN RAISE EXCEPTION 'Nguyên liệu % đang ngừng sử dụng.',mat.code; END IF;
      u:=lower(btrim(entry.unit));
      IF p_recover THEN
        -- The private recovery batch independently verifies the reviewed kg
        -- and unit exceptions before invoking this branch.
        amount:=entry.quantity;
      ELSIF u=lower(btrim(mat.base_unit)) THEN
        amount:=entry.quantity;
      ELSIF u=lower(btrim(mat.purchase_unit)) THEN
        amount:=entry.quantity*mat.purchase_to_base;
      ELSIF EXISTS (
        SELECT 1 FROM public.bom_item_documents d
        WHERE d.request->>'source'='tn_purchase' AND d.request->>'purchaseId'=bill.id
          AND d.item_id=mat.id AND d.request->>'historicalUnit'=u
          AND d.request->>'historicalLine'=entry.id AND mat.base_unit='kg'
      ) THEN
        -- Only the original line can retain its verified legacy unit label.
        amount:=entry.quantity;
      ELSE
        RAISE EXCEPTION 'Đơn vị của % không khớp kho. Hãy chọn % hoặc %.',mat.code,mat.base_unit,mat.purchase_unit;
      END IF;
      IF amount<=0 OR amount<>round(amount,4) THEN
        RAISE EXCEPTION 'Số lượng sau quy đổi của % phải dương và có tối đa 4 số thập phân.',mat.code;
      END IF;
      k:=mat.id::text;
      target:=jsonb_set(target,ARRAY[k],to_jsonb(coalesce((target->>k)::numeric,0)+amount));
    END LOOP;
  END IF;

  FOR entry IN
    WITH earlier AS (
      SELECT d.item_id,sum(m.delta) qty
      FROM public.bom_item_documents d JOIN public.bom_item_movements m ON m.document_id=d.id
      WHERE d.request->>'source'='tn_purchase' AND d.request->>'purchaseId'=bill.id GROUP BY d.item_id
    ), desired AS (SELECT key::uuid item_id,value::numeric qty FROM jsonb_each_text(target))
    SELECT coalesce(a.item_id,b.item_id) item_id,coalesce(b.qty,0)-coalesce(a.qty,0) delta
      FROM earlier a FULL JOIN desired b USING(item_id)
      WHERE coalesce(a.qty,0)<>coalesce(b.qty,0) ORDER BY 1
  LOOP
    SELECT * INTO STRICT mat FROM public.bom_items WHERE id=entry.item_id FOR UPDATE;
    IF mat.removed_at IS NOT NULL THEN
      RAISE EXCEPTION 'Mã % của phiếu % đã bị xóa. Cần đối chiếu kho trước khi sửa hoặc hủy.',mat.code,bill.code;
    END IF;
    SELECT coalesce((SELECT quantity FROM public.bom_item_balances WHERE item_id=mat.id),0) INTO stock;
    IF stock+entry.delta<0 THEN
      RAISE EXCEPTION 'Kho nguyên liệu thiếu % % của mã % để điều chỉnh phiếu %. Hãy kiểm tra tồn thực tế.',
        -(stock+entry.delta),mat.base_unit,mat.code,bill.code;
    END IF;
    k:=CASE WHEN entry.delta>0 THEN 'receipt' ELSE 'issue' END;
    req:=gen_random_uuid();
    INSERT INTO public.bom_item_documents(actor_id,request_key,kind,item_id,request)
    VALUES(p_actor,req,k,mat.id,jsonb_build_object(
      'kind',k,'itemId',mat.id,'requestKey',req,'quantity',abs(entry.delta),'unit','base','baseUnit',mat.base_unit,
      'source','tn_purchase','materialCode',mat.code,'purchaseId',bill.id,'purchaseCode',bill.code,'recovered',p_recover,
      'note',CASE WHEN p_recover THEN 'Khôi phục từ ' WHEN bill.status='cancelled' THEN 'Hủy ' ELSE 'Đồng bộ ' END||bill.code)
      || CASE WHEN p_recover THEN coalesce((
        SELECT jsonb_build_object('historicalLine',i.id,'historicalUnit',lower(btrim(i.unit)))
        FROM public.purchase_items i WHERE i.purchase_id=bill.id AND lower(btrim(i.item_code))=lower(btrim(mat.code))
          AND lower(btrim(i.unit))<>'kg' LIMIT 1
      ),'{}'::jsonb) ELSE '{}'::jsonb END)
      RETURNING id INTO doc;
    PERFORM private.bom_apply_item_delta(mat.id,entry.delta,k,doc,NULL,p_actor);
    changed:=true;
  END LOOP;
  IF changed THEN PERFORM private.inventory_charge(8704); END IF;
END $$;

CREATE FUNCTION private.tn_purchase_post() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE actor public.profiles;
BEGIN
  IF public.p107_is_executing() THEN RETURN NULL; END IF;
  IF TG_OP='UPDATE' AND (OLD.status,OLD.last_edit_hash) IS NOT DISTINCT FROM
      (NEW.status,NEW.last_edit_hash) THEN RETURN NULL; END IF;
  IF auth.uid() IS NULL THEN
    -- Trusted database maintenance / isolated backup restore. No business
    -- posting outside the authenticated purchase flow.
    RETURN NULL;
  END IF;
  actor:=private.inventory_require_manager();
  IF actor.auth_user_id IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'Phiên đăng nhập không hợp lệ.'; END IF;
  PERFORM private.tn_sync_purchase(NEW.id,actor.auth_user_id);
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION private.tn_sync_purchase(text,uuid,boolean),private.tn_purchase_post()
  FROM PUBLIC,anon,authenticated;
-- New receipts insert the header before its lines. Amendments save last_edit_hash
-- after the final line. Payment changes and month-close purges are not receipts.
CREATE CONSTRAINT TRIGGER tn_purchase_post AFTER INSERT OR UPDATE OF status,last_edit_hash
  ON public.purchases DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION private.tn_purchase_post();

UPDATE public.retention_control SET expected_trigger_hash=public.p107_trigger_fingerprint() WHERE id;
INSERT INTO public.schema_migrations(version,description)
VALUES ('0171','Post completed raw material purchases and net amendments to Thai Nguyen BOM stock');
COMMIT;
