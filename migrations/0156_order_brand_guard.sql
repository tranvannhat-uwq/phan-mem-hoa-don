BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='15s';

-- Fail closed if another change to the retention trigger set is pending review.
DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.retention_control
      WHERE id AND expected_trigger_hash=public.p107_trigger_fingerprint()) THEN
    RAISE EXCEPTION '0156: retention trigger set changed';
  END IF;
END $guard$;

-- Both RPCs write canonical items to orders. Drafts are direct upserts.
-- Use the catalogue to resolve each variant, never trust a client brand label.
CREATE FUNCTION private.check_order_brand() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE
  assigned text;
  required_key text;
  main_key text;
  line record;
BEGIN
  IF public.p107_is_executing() OR jsonb_array_length(NEW.items::jsonb)=0 THEN RETURN NEW; END IF;
  IF nullif(NEW.customer_id,'') IS NOT NULL THEN
    IF auth.uid() IS NOT NULL AND NOT public.can_access_customer(NEW.customer_id) THEN
      RAISE EXCEPTION 'Nhãn đơn hàng. Hãy chọn lại khách hàng trước khi lưu.';
    END IF;
    SELECT coalesce(b.name,c.assigned_brand) INTO assigned
    FROM public.customers c LEFT JOIN public.brands b ON b.id=c.assigned_brand
    WHERE c.id=NEW.customer_id FOR SHARE OF c;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Nhãn đơn hàng. Hãy chọn lại khách hàng trước khi lưu.';
    END IF;
  END IF;
  required_key:=regexp_replace(lower(coalesce(assigned,'')),'[[:space:]]+','','g');
  FOR line IN
    SELECT i.n, coalesce(p.variant_code,p.code) AS code,
      regexp_replace(lower(coalesce(b.name,p.brand,'')),'[[:space:]]+','','g') AS key
    FROM jsonb_array_elements(NEW.items::jsonb) WITH ORDINALITY AS i(item,n)
    LEFT JOIN public.products p ON p.id=coalesce(nullif(i.item->>'variantId',''),i.item->>'productId')
    LEFT JOIN public.brands b ON b.id=p.brand_id
    ORDER BY i.n
  LOOP
    IF line.key='' THEN
      RAISE EXCEPTION 'Nhãn đơn hàng. Không xác định được nhãn của dòng %. Hãy chọn lại sản phẩm.',line.n;
    END IF;
    IF line.key IN ('festiva','festivanano') THEN CONTINUE; END IF;
    IF required_key NOT IN ('','all','tấtcả','tatca') THEN
      IF required_key<>line.key THEN
        RAISE EXCEPTION 'Nhãn đơn hàng. Dòng % (%) không thuộc nhãn % của đại lý. Hãy chọn lại sản phẩm hoặc khách hàng.',line.n,line.code,assigned;
      END IF;
    ELSIF main_key IS NOT NULL AND main_key<>line.key THEN
      RAISE EXCEPTION 'Nhãn đơn hàng. Dòng % (%) khác nhãn chính. Mỗi đơn chỉ được có một nhãn chính và có thể kèm FESTIVA.',line.n,line.code;
    END IF;
    main_key:=line.key;
  END LOOP;
  RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION private.check_order_brand() FROM PUBLIC,anon,authenticated;

-- Notes, cancellations and returns do not rewrite the products or customer.
CREATE TRIGGER guard_draft_brand BEFORE INSERT OR UPDATE OF items,customer_id ON public.draft_orders
FOR EACH ROW EXECUTE FUNCTION private.check_order_brand();
CREATE TRIGGER guard_order_brand BEFORE INSERT OR UPDATE OF items,customer_id ON public.orders
FOR EACH ROW EXECUTE FUNCTION private.check_order_brand();

UPDATE public.retention_control SET expected_trigger_hash=public.p107_trigger_fingerprint() WHERE id;
INSERT INTO public.schema_migrations(version,description)
VALUES ('0156','Validate dealer and single main brand on drafts, sales and amendments, allowing FESTIVA');
COMMIT;
