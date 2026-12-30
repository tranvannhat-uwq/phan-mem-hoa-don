BEGIN;

-- Only a single, freshly identified item may be removed. Use the same lock
-- order as retention and warehouse writes. Never cascade into documents.
CREATE FUNCTION private.tn_delete_item(p_input jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE
  actor public.profiles;
  target text := p_input->>'id';
  category text := p_input->>'kind';
  material public.bom_items;
  product public.products;
  sku text;
  label text;
  cutoff_at timestamptz;
  price_count integer := 0;
BEGIN
  actor := private.inventory_require_manager();
  IF auth.uid() IS NULL OR actor.auth_user_id IS DISTINCT FROM auth.uid()
     OR coalesce(actor.role,'') NOT IN ('admin','accounting') THEN
    RAISE EXCEPTION 'Chỉ Admin và Kế toán được xóa mã kho.' USING ERRCODE='42501';
  END IF;
  IF coalesce(category,'') NOT IN ('raw','packaging','semi','sku')
     OR nullif(target,'') IS NULL OR octet_length(p_input::text)>4096 THEN
    RAISE EXCEPTION 'Thông tin mã cần xóa không hợp lệ.';
  END IF;
  SELECT cutoff INTO STRICT cutoff_at FROM public.retention_control WHERE id FOR SHARE NOWAIT;
  PERFORM 1 FROM public.inventory_control WHERE id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'Không xác định được kho.'; END IF;

  IF category<>'sku' THEN
    SELECT * INTO material FROM public.bom_items WHERE id=target::uuid FOR UPDATE NOWAIT;
    IF NOT FOUND OR material.kind<>category OR material.code IS DISTINCT FROM (p_input->>'code')
       OR material.name IS DISTINCT FROM (p_input->>'name') THEN
      RAISE EXCEPTION 'Vật tư đã thay đổi hoặc đã bị xóa. Hãy tải lại danh sách.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.bom_item_balances WHERE item_id=material.id AND quantity<>0) THEN
      RAISE EXCEPTION 'Vật tư còn tồn kho nên không thể xóa.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.bom_lines WHERE item_id=material.id)
       OR EXISTS (SELECT 1 FROM public.bom_versions WHERE output_kind='semi' AND output_id=material.id::text) THEN
      RAISE EXCEPTION 'Vật tư đã được dùng trong công thức sản xuất nên không thể xóa.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.bom_item_documents WHERE item_id=material.id)
       OR EXISTS (SELECT 1 FROM public.bom_item_movements WHERE item_id=material.id) THEN
      RAISE EXCEPTION 'Vật tư đã có phiếu kho hoặc lệnh sản xuất. Cần giữ mã để tra cứu lịch sử.';
    END IF;
    -- Purchase vouchers carry their own code, name and price snapshots.
    DELETE FROM public.bom_item_balances WHERE item_id=material.id AND quantity=0;
    DELETE FROM public.bom_items WHERE id=material.id;
    INSERT INTO public.audit_logs(table_name,action,record_id,old_data,performed_by)
      VALUES ('bom_items','DELETE',target,to_jsonb(material),actor.auth_user_id::text);
  ELSE
    SELECT * INTO product FROM public.products WHERE id=target AND NOT is_legacy FOR UPDATE NOWAIT;
    IF NOT FOUND OR coalesce(nullif(product.packaging_name,''),nullif(product.package_type,'')) IS NULL THEN
      RAISE EXCEPTION 'Không tìm thấy mã sản phẩm trong kho. Hãy tải lại danh sách.';
    END IF;
    sku:=coalesce(nullif(product.variant_code,''),product.code);
    label:=coalesce((SELECT name FROM public.brands WHERE id=product.brand_id),product.brand,'');
    IF sku IS DISTINCT FROM (p_input->>'code') OR left(label,60) IS DISTINCT FROM (p_input->>'brand')
      OR left(product.name,100) IS DISTINCT FROM (p_input->>'name') THEN
      RAISE EXCEPTION 'Sản phẩm đã thay đổi. Hãy tải lại và kiểm tra mã, nhãn hàng.';
    END IF;
    IF private.nano10_mn_product(target) OR product.brand='NANO10 MN' THEN
      RAISE EXCEPTION 'Không thể xóa mã Kho Miền Nam tại Kho Thái Nguyên.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.inventory_balances WHERE product_id=target AND quantity<>0) THEN
      RAISE EXCEPTION 'Sản phẩm còn tồn kho nên không thể xóa.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.inventory_movements WHERE product_id=target)
      OR EXISTS (SELECT 1 FROM public.inventory_order_positions WHERE product_id=target)
      OR EXISTS (SELECT 1 FROM public.retention_inventory_balances WHERE product_id=target)
      OR EXISTS (SELECT 1 FROM public.inventory_product_sync WHERE product_id=target
                 AND (enabled_at IS NOT NULL OR count_document_id IS NOT NULL OR revision<>0))
      OR EXISTS (SELECT 1 FROM public.inventory_documents WHERE request->'items' @> jsonb_build_array(jsonb_build_object('productId',target)))
      OR EXISTS (SELECT 1 FROM public.finished_goods_stock WHERE product_code IN (sku,product.code) AND brand IN (label,product.brand)) THEN
      RAISE EXCEPTION 'Sản phẩm đã có lịch sử kho, kiểm kê hoặc đồng bộ đơn hàng nên không thể xóa.';
    END IF;
    IF product.retain_dealer_support_history
      OR EXISTS (SELECT 1 FROM public.dealer_support_history WHERE product_id=target)
      OR EXISTS (SELECT 1 FROM public.bom_versions WHERE output_kind='sku' AND output_id=target)
      OR EXISTS (SELECT 1 FROM public.products WHERE id<>target AND target IN (parent_product_id,base_product_id))
      OR EXISTS (SELECT 1 FROM public.bom_items i WHERE to_jsonb(i)->>'source_product_id'=target) THEN
      RAISE EXCEPTION 'Mã đã liên kết với công thức, hàng cấp hoặc quy cách khác nên không thể xóa.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.order_items WHERE target IN (product_id,variant_id)
        OR (nullif(variant_id,'') IS NULL AND nullif(product_id,'') IS NULL
          AND coalesce(variant_code_snapshot,product_code_snapshot) IN (sku,product.code)))
       OR EXISTS (SELECT 1 FROM public.sales_return_items WHERE target IN (product_id,variant_id)) THEN
      RAISE EXCEPTION 'Mã đã có đơn bán hoặc phiếu trả hàng nên không thể xóa.';
    END IF;
    IF cutoff_at IS NOT NULL AND (product.created_at IS NULL OR product.created_at<cutoff_at) THEN
      RAISE EXCEPTION 'Mã có từ trước kỳ dữ liệu còn lưu. Không thể xác minh mã chưa từng sử dụng. Bạn có thể ngừng áp dụng trong Danh mục sản phẩm.';
    END IF;
    -- Draft and purchase lines are snapshots without a foreign key.
    LOCK TABLE public.draft_orders, public.purchase_items IN SHARE MODE NOWAIT;
    IF EXISTS (SELECT 1 FROM public.purchase_items
               WHERE upper(btrim(item_code)) IN (upper(btrim(sku)),upper(btrim(product.code))))
      OR EXISTS (SELECT 1 FROM public.audit_logs a
        CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(a.old_data->'items')='array'
          THEN a.old_data->'items' ELSE '[]'::jsonb END) p(line)
        WHERE a.table_name='purchases' AND upper(btrim(line->>'code')) IN (upper(btrim(sku)),upper(btrim(product.code)))) THEN
      RAISE EXCEPTION 'Mã đã có trên phiếu mua hàng nên không thể xóa.';
    END IF;
    IF EXISTS (
      SELECT 1 FROM (
        SELECT items FROM public.draft_orders UNION ALL SELECT items FROM public.orders
        UNION ALL SELECT old_data->'items' FROM public.order_amendments
        UNION ALL SELECT new_data->'items' FROM public.order_amendments
      ) d CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(d.items)='array' THEN d.items ELSE '[]'::jsonb END) j(line)
      WHERE target IN (line->>'productId',line->>'variantId',line->>'product_id',line->>'variant_id',line#>>'{product,id}')
        OR (coalesce(nullif(line->>'variantId',''),nullif(line->>'productId','')) IS NULL
          AND coalesce(line->>'variantCode',line->>'productCode',line->>'code') IN (sku,product.code))
    ) THEN RAISE EXCEPTION 'Mã đang có trong đơn nháp, đơn hàng hoặc lịch sử sửa đơn nên không thể xóa.'; END IF;
    IF EXISTS (SELECT 1 FROM public.price_list_items WHERE target IN (product_id,variant_id)
               AND product_id IS DISTINCT FROM variant_id AND nullif(variant_id,'') IS NOT NULL) THEN
      RAISE EXCEPTION 'Dòng giá đang liên kết với mã khác nên không thể xóa.';
    END IF;
    DELETE FROM public.inventory_product_sync WHERE product_id=target AND revision=0 AND enabled_at IS NULL AND count_document_id IS NULL;
    DELETE FROM public.inventory_balances WHERE product_id=target AND quantity=0;
    DELETE FROM public.price_list_items WHERE product_id=target AND (nullif(variant_id,'') IS NULL OR variant_id=target);
    GET DIAGNOSTICS price_count=ROW_COUNT;
    DELETE FROM public.products WHERE id=target;
  END IF;
  RETURN jsonb_build_object('deleted',true,'id',target,'kind',category,'prices',price_count);
EXCEPTION
  WHEN lock_not_available OR deadlock_detected THEN RAISE EXCEPTION 'Kho đang cập nhật. Hãy tải lại rồi thử lại.';
  WHEN foreign_key_violation THEN RAISE EXCEPTION 'Mã đang được sử dụng ở chứng từ khác nên không thể xóa.';
  WHEN invalid_text_representation THEN RAISE EXCEPTION 'Mã vật tư không hợp lệ.';
END $fn$;

-- Resolve the private function at definition time without opening the private schema.
CREATE FUNCTION public.rpc_tn_delete_item(p_input jsonb) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path=pg_catalog
RETURN private.tn_delete_item(p_input);
REVOKE ALL ON FUNCTION private.tn_delete_item(jsonb),public.rpc_tn_delete_item(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION private.tn_delete_item(jsonb),public.rpc_tn_delete_item(jsonb) TO authenticated;
INSERT INTO public.schema_migrations(version,description)
VALUES ('0166','Guard single-item deletion in Thai Nguyen material and product stock');
NOTIFY pgrst, 'reload schema';
COMMIT;
