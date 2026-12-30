BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='20s';

-- Preserve the original identity for documents while allowing a fresh item
-- to reuse the displayed code. Normal inactive items remain visible.
ALTER TABLE public.bom_items ADD COLUMN removed_at timestamptz,
  ADD CONSTRAINT bom_removed_inactive CHECK (removed_at IS NULL OR NOT is_active);
CREATE UNIQUE INDEX bom_items_current_code ON public.bom_items(code) WHERE removed_at IS NULL;
ALTER TABLE public.bom_items DROP CONSTRAINT bom_items_code_key;

-- Keep the existing role, retention, SKU, page and egress checks. Stop if the
-- installed function bodies differ at the points being changed.
DO $patch$
DECLARE
  win text:=replace(pg_get_functiondef('public.rpc_bom_window(jsonb)'::regprocedure),chr(13),'');
  edit text:=replace(pg_get_functiondef('public.rpc_bom_save_item(jsonb)'::regprocedure),chr(13),'');
  del text:=replace(pg_get_functiondef('private.tn_delete_item(jsonb)'::regprocedure),chr(13),'');
  a int:=strpos(del,'IF EXISTS (SELECT 1 FROM public.bom_item_balances WHERE item_id=material.id');
  b int:=strpos(del,'SELECT * INTO product FROM public.products');
BEGIN
  IF a=0 OR b<=a OR strpos(del,'private.inventory_require_manager()')=0
     OR strpos(del,'material.code IS DISTINCT FROM')=0
     OR strpos(del,'public.inventory_control WHERE id FOR UPDATE NOWAIT')=0
     OR strpos(win,'WHERE (cursor_text IS NULL OR i.code>cursor_text)')=0
     OR strpos(edit,'public.bom_items i WHERE lower(btrim(i.code))')=0
     OR strpos(edit,'WHERE i.id = v_item_id FOR UPDATE;')=0 THEN
    RAISE EXCEPTION '0168: unexpected warehouse definitions';
  END IF;
  EXECUTE replace(win,'WHERE (cursor_text IS NULL OR i.code>cursor_text)',
    'WHERE i.removed_at IS NULL AND (cursor_text IS NULL OR i.code>cursor_text)');
  edit:=replace(edit,'public.bom_items i WHERE lower(btrim(i.code))',
    'public.bom_items i WHERE i.removed_at IS NULL AND lower(btrim(i.code))');
  EXECUTE replace(edit,'WHERE i.id = v_item_id FOR UPDATE;',
    'WHERE i.id = v_item_id AND i.removed_at IS NULL FOR UPDATE;');

  del:=left(del,a-1)||$body$
    DECLARE
      stock numeric;
      document_id uuid;
      request_id uuid:=gen_random_uuid();
    BEGIN
      IF material.removed_at IS NOT NULL THEN
        RAISE EXCEPTION 'Vật tư đã bị xóa. Hãy tải lại danh sách.';
      END IF;
      SELECT quantity INTO stock FROM public.bom_item_balances WHERE item_id=material.id FOR UPDATE NOWAIT;
      stock:=coalesce(stock,0);
      IF stock<>0 AND NOT (p_input ? 'expectedQuantity') THEN
        RAISE EXCEPTION 'Vật tư còn tồn. Hãy tải lại và xác nhận số tồn trước khi xóa.';
      END IF;
      IF (p_input ? 'expectedQuantity') AND
        (jsonb_typeof(p_input->'expectedQuantity') IS DISTINCT FROM 'number'
         OR (p_input->>'expectedQuantity')::numeric IS DISTINCT FROM stock
         OR p_input->>'baseUnit' IS DISTINCT FROM material.base_unit) THEN
        RAISE EXCEPTION 'Tồn kho hoặc đơn vị đã thay đổi. Hãy tải lại và kiểm tra trước khi xóa.';
      END IF;
      IF EXISTS (SELECT 1 FROM public.bom_lines WHERE item_id=material.id)
         OR EXISTS (SELECT 1 FROM public.bom_versions WHERE output_kind='semi' AND output_id=material.id::text) THEN
        RAISE EXCEPTION 'Vật tư đã được dùng trong công thức sản xuất nên không thể xóa.';
      END IF;
      IF stock<>0 THEN
        -- Same count ledger as rpc_bom_post_item, including inactive items.
        INSERT INTO public.bom_item_documents(actor_id,request_key,kind,item_id,request)
          VALUES(actor.auth_user_id,request_id,'count',material.id,jsonb_build_object(
            'kind','count','itemId',material.id,'requestKey',request_id,'quantity',0,
            'expectedQuantity',stock,'unit','base','baseUnit',material.base_unit,
            'note','Đưa tồn về 0 khi xóa vật tư','reason','remove_material'))
          RETURNING id INTO document_id;
        PERFORM private.bom_apply_item_delta(material.id,-stock,'count',document_id,NULL,actor.auth_user_id);
        PERFORM private.inventory_charge(8704);
      END IF;
      IF EXISTS (SELECT 1 FROM public.bom_item_documents WHERE item_id=material.id)
         OR EXISTS (SELECT 1 FROM public.bom_item_movements WHERE item_id=material.id) THEN
        IF NOT (p_input ? 'expectedQuantity') THEN
          RAISE EXCEPTION 'Vật tư đã có phiếu kho. Hãy tải lại và xác nhận trước khi xóa.';
        END IF;
        UPDATE public.bom_items SET is_active=false, removed_at=now() WHERE id=material.id;
      ELSE
        DELETE FROM public.bom_item_balances WHERE item_id=material.id AND quantity=0;
        DELETE FROM public.bom_items WHERE id=material.id;
      END IF;
      INSERT INTO public.audit_logs(table_name,action,record_id,old_data,performed_by)
        VALUES ('bom_items','DELETE',target,to_jsonb(material)||jsonb_build_object(
          'quantity',stock,'reference_id',document_id),actor.auth_user_id::text);
    END;
  ELSE
    $body$||substr(del,b);
  EXECUTE del;
END $patch$;
INSERT INTO public.schema_migrations(version,description)
VALUES ('0168','Retire Thai Nguyen materials with a confirmed count adjustment and preserved history');
NOTIFY pgrst, 'reload schema';
COMMIT;
