BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '20s';

-- The southern catalogue, quantities and postings are independent of the
-- northern inventory, shared product master, financial documents and orders.
CREATE TABLE public.south_inventory_products (
  code text PRIMARY KEY CHECK (length(code) BETWEEN 1 AND 64),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  unit text NOT NULL CHECK (unit = 'kg'),
  quantity numeric(18,4) NOT NULL CHECK (quantity >= 0),
  updated_at timestamptz NOT NULL
);

-- Packs point to the same kg balance. Their own quantities must never be
-- added to that balance a second time, even when aliases share a factor.
CREATE TABLE public.south_inventory_variants (
  code text PRIMARY KEY CHECK (length(code) BETWEEN 1 AND 64),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  unit text NOT NULL CHECK (length(unit) BETWEEN 1 AND 32),
  factor numeric(14,4) NOT NULL CHECK (factor > 0 AND factor <= 100000000),
  group_code text NOT NULL REFERENCES public.south_inventory_products(code)
);
CREATE INDEX south_inventory_variant_group ON public.south_inventory_variants (group_code);

CREATE TABLE public.south_inventory_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL,
  actor_name text NOT NULL,
  request_key uuid NOT NULL,
  request_hash text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('receipt','issue','count','opening')),
  source text NOT NULL CHECK (source IN ('manual','excel')),
  note text NOT NULL CHECK (length(note) <= 240),
  lines integer NOT NULL CHECK (lines BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL,
  UNIQUE (actor_id, request_key)
);
CREATE INDEX south_inventory_docs_date ON public.south_inventory_documents (created_at DESC, id DESC);
CREATE UNIQUE INDEX south_inventory_one_opening ON public.south_inventory_documents (kind) WHERE kind='opening';

CREATE TABLE public.south_inventory_movements (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  document_id uuid NOT NULL REFERENCES public.south_inventory_documents(id),
  code text NOT NULL REFERENCES public.south_inventory_products(code),
  balance_before numeric(18,4) NOT NULL CHECK (balance_before >= 0),
  delta numeric(18,4) NOT NULL,
  balance_after numeric(18,4) NOT NULL CHECK (balance_after >= 0),
  packs jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(packs)='array'),
  CHECK (balance_before + delta = balance_after),
  UNIQUE (document_id, code)
);
CREATE INDEX south_inventory_history ON public.south_inventory_movements (code, id DESC);

ALTER TABLE public.south_inventory_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.south_inventory_variants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.south_inventory_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.south_inventory_movements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.south_inventory_products, public.south_inventory_variants, public.south_inventory_documents,
  public.south_inventory_movements FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.south_inventory_movements_id_seq FROM PUBLIC, anon, authenticated;

-- Include these independent tables in recovery bundles only. No monthly
-- deletion rules or order triggers apply to this warehouse.
DO $backup$
DECLARE original text;
BEGIN
  original := pg_get_functiondef('public.p107_snapshot_tables(boolean)'::regprocedure);
  IF strpos(original, '''inventory_control''') = 0 THEN
    RAISE EXCEPTION '0147: unexpected retention snapshot list';
  END IF;
  EXECUTE replace(original, '''inventory_control''',
    '''south_inventory_products'',''south_inventory_variants'',''south_inventory_documents'',''south_inventory_movements'',''inventory_control''');
END $backup$;

-- Owner-only opening import and normal authenticated RPC share validation.
-- Invoker rights: this helper alone confers no table privileges.
CREATE FUNCTION private.south_inventory_post_core(p_input jsonb, p_actor_id uuid, p_actor_name text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $core$
DECLARE
  prior public.south_inventory_documents%ROWTYPE;
  product public.south_inventory_products%ROWTYPE;
  variant public.south_inventory_variants%ROWTYPE;
  v_kind text := p_input->>'kind';
  v_source text := p_input->>'source';
  v_note text := btrim(coalesce(p_input->>'note',''));
  v_key uuid;
  v_hash text;
  v_lines integer;
  v_doc uuid;
  posted_at timestamptz;
  item jsonb;
  sku text;
  item_name text;
  item_unit text;
  qty numeric;
  previous numeric;
  updated numeric;
  is_new boolean;
  part jsonb;
  pack_code text;
  pack_unit text;
  pack_name text;
  pack_factor numeric;
  total_kg numeric;
  details jsonb;
  valid_packs boolean;
BEGIN
  IF jsonb_typeof(p_input) IS DISTINCT FROM 'object' OR octet_length(p_input::text) > 3000000
    OR jsonb_typeof(p_input->'items') IS DISTINCT FROM 'array'
    OR v_kind IS NULL OR v_kind NOT IN ('receipt','issue','count','opening')
    OR v_source IS NULL OR v_source NOT IN ('manual','excel')
    OR (p_input ? 'note' AND jsonb_typeof(p_input->'note') <> 'string')
    OR length(v_note) > 240 THEN
    RAISE EXCEPTION 'Phiếu kho miền Nam không hợp lệ. Ghi chú tối đa 240 ký tự.';
  END IF;
  v_lines := jsonb_array_length(p_input->'items');
  IF v_lines NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'Mỗi phiếu cần từ 1 đến 2.000 sản phẩm.';
  END IF;
  IF coalesce(p_input->>'requestKey','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'Thiếu hoặc sai mã yêu cầu ghi phiếu.';
  END IF;
  v_key := (p_input->>'requestKey')::uuid;
  v_hash := encode(sha256(convert_to(p_input::text,'UTF8')), 'hex');

  -- Serialize southern writes only. This covers new codes with no row to
  -- lock yet, retries and the monotonic movement watermark for paged exports.
  PERFORM pg_advisory_xact_lock(hashtextextended('sovie-south-inventory-post',0));
  SELECT * INTO prior FROM public.south_inventory_documents d
    WHERE d.actor_id = p_actor_id AND d.request_key = v_key;
  IF FOUND THEN
    IF prior.request_hash <> v_hash THEN
      RAISE EXCEPTION 'Mã yêu cầu này đã được sử dụng cho một phiếu khác.';
    END IF;
    RETURN jsonb_build_object('id', prior.id, 'replayed', true, 'lines', prior.lines);
  END IF;
  IF v_kind = 'opening' AND (EXISTS (SELECT 1 FROM public.south_inventory_documents)
     OR EXISTS (SELECT 1 FROM public.south_inventory_products)) THEN
    RAISE EXCEPTION 'Chỉ được khởi tạo số dư đầu kỳ một lần trên kho miền Nam còn trống.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_input->'items') AS entry
    GROUP BY upper(btrim(entry->>'code')) HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Mã sản phẩm bị trùng trong cùng phiếu.';
  END IF;

  posted_at := clock_timestamp();
  INSERT INTO public.south_inventory_documents
    (actor_id, actor_name, request_key, request_hash, kind, source, note, lines, created_at)
  VALUES (p_actor_id, p_actor_name,
    v_key, v_hash, v_kind, v_source, v_note, v_lines, posted_at)
  RETURNING id INTO v_doc;

  FOR item IN SELECT value FROM jsonb_array_elements(p_input->'items') LOOP
    sku := upper(btrim(item->>'code'));
    item_name := btrim(item->>'name');
    item_unit := lower(btrim(item->>'unit'));
    IF jsonb_typeof(item->'code') IS DISTINCT FROM 'string' OR length(sku) NOT BETWEEN 1 AND 64
      OR jsonb_typeof(item->'name') IS DISTINCT FROM 'string' OR length(item_name) NOT BETWEEN 1 AND 160
      OR jsonb_typeof(item->'unit') IS DISTINCT FROM 'string' OR item_unit <> 'kg'
      OR (sku || item_name || item_unit) ~ '[[:cntrl:]]' THEN
      RAISE EXCEPTION 'Cần mã nhóm (tối đa 64 ký tự), tên (160 ký tự) và đơn vị tính kg.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.south_inventory_variants v WHERE v.code=sku) THEN
      RAISE EXCEPTION 'Mã % đã được dùng cho một quy cách, không thể dùng làm mã nhóm.', sku;
    END IF;
    IF jsonb_typeof(item->'quantity') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'Cần nhập số lượng cho mã %.', sku;
    END IF;
    qty := (item->>'quantity')::numeric;
    IF qty NOT BETWEEN 0 AND 100000000 OR qty <> round(qty,4) OR (v_kind IN ('receipt','issue') AND qty = 0) THEN
      RAISE EXCEPTION 'Số lượng của mã % không hợp lệ. Tối đa 4 chữ số thập phân, chỉ kiểm kê được nhập 0.', sku;
    END IF;
    SELECT * INTO product FROM public.south_inventory_products p WHERE p.code = sku FOR UPDATE;
    is_new := NOT FOUND;
    IF is_new AND v_kind = 'issue' THEN
      RAISE EXCEPTION 'Mã % chưa có trong kho miền Nam, không thể xuất.', sku;
    END IF;
    IF NOT is_new AND (lower(item_name) <> lower(product.name) OR lower(item_unit) <> lower(product.unit)) THEN
      RAISE EXCEPTION 'Tên hoặc đơn vị tính của mã % khác với danh mục kho miền Nam.', sku;
    END IF;
    previous := coalesce(product.quantity,0);
    IF v_kind = 'count' OR item ? 'expectedQuantity' THEN
      IF (is_new AND jsonb_typeof(item->'expectedQuantity') IS DISTINCT FROM 'null')
        OR (NOT is_new AND jsonb_typeof(item->'expectedQuantity') IS DISTINCT FROM 'number') THEN
        RAISE EXCEPTION 'Mã % chưa được đối chiếu hoặc danh mục đã thay đổi. Hãy tải lại tồn kho.', sku;
      END IF;
      IF NOT is_new AND previous <> (item->>'expectedQuantity')::numeric THEN
        RAISE EXCEPTION 'Tồn kho mã % đã thay đổi. Hãy tải lại và kiểm tra trước khi lưu.', sku;
      END IF;
    END IF;
    IF v_kind IN ('count','opening') THEN
      updated := qty;
    ELSE
      updated := previous + CASE WHEN v_kind = 'issue' THEN -qty ELSE qty END;
    END IF;
    IF updated < 0 THEN
      RAISE EXCEPTION 'Mã % không đủ tồn để xuất. Hiện còn % %.', sku, previous, product.unit;
    END IF;
    INSERT INTO public.south_inventory_products (code, name, unit, quantity, updated_at)
    VALUES (sku, item_name, item_unit, updated, posted_at)
    ON CONFLICT (code) DO UPDATE SET quantity = excluded.quantity, updated_at = excluded.updated_at;

    IF item ? 'variants' THEN
      IF v_kind='issue' OR jsonb_typeof(item->'variants') <> 'array' THEN
        RAISE EXCEPTION 'Danh sách quy cách không hợp lệ hoặc được gửi trong phiếu xuất.';
      END IF;
      IF jsonb_array_length(item->'variants') > 2000 OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(item->'variants') AS v
        GROUP BY upper(btrim(v->>'code')) HAVING count(*)>1
      ) THEN RAISE EXCEPTION 'Mã quy cách trùng hoặc vượt 2.000 dòng cho nhóm %.', sku; END IF;
      FOR part IN SELECT value FROM jsonb_array_elements(item->'variants') LOOP
        pack_code := upper(btrim(part->>'code'));
        pack_name := btrim(part->>'name');
        pack_unit := btrim(part->>'unit');
        IF jsonb_typeof(part->'code') IS DISTINCT FROM 'string' OR length(pack_code) NOT BETWEEN 1 AND 64
          OR jsonb_typeof(part->'name') IS DISTINCT FROM 'string' OR length(pack_name) NOT BETWEEN 1 AND 160
          OR jsonb_typeof(part->'unit') IS DISTINCT FROM 'string' OR length(pack_unit) NOT BETWEEN 1 AND 32
          OR (pack_code || pack_name || pack_unit) ~ '[[:cntrl:]]'
          OR jsonb_typeof(part->'factor') IS DISTINCT FROM 'number' THEN
          RAISE EXCEPTION 'Quy cách của nhóm % cần mã, tên, đơn vị và số kg quy đổi hợp lệ.', sku;
        END IF;
        pack_factor := (part->>'factor')::numeric;
        IF pack_factor <= 0 OR pack_factor > 100000000 OR pack_factor <> round(pack_factor,4) THEN
          RAISE EXCEPTION 'Quy cách % cần hệ số kg dương, tối đa 4 chữ số thập phân.', pack_code;
        END IF;
        IF EXISTS (SELECT 1 FROM public.south_inventory_products p WHERE p.code=pack_code) THEN
          RAISE EXCEPTION 'Mã quy cách % đã được dùng làm mã nhóm.', pack_code;
        END IF;
        SELECT * INTO variant FROM public.south_inventory_variants v WHERE v.code=pack_code;
        IF FOUND THEN
          IF variant.group_code <> sku OR variant.factor <> pack_factor
            OR lower(variant.name) <> lower(pack_name) OR lower(variant.unit) <> lower(pack_unit) THEN
            RAISE EXCEPTION 'Mã % đã có quy cách hoặc nhóm khác trong kho miền Nam.', pack_code;
          END IF;
        ELSE
          INSERT INTO public.south_inventory_variants (code,name,unit,factor,group_code)
          VALUES (pack_code,pack_name,pack_unit,pack_factor,sku);
        END IF;
      END LOOP;
    END IF;

    details := '[]';
    IF item ? 'packs' THEN
      IF v_kind NOT IN ('receipt','issue') OR jsonb_typeof(item->'packs') <> 'array' THEN
        RAISE EXCEPTION 'Chỉ dùng chi tiết quy đổi trên phiếu nhập hoặc xuất.';
      END IF;
      IF jsonb_array_length(item->'packs') NOT BETWEEN 1 AND 2000 OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(item->'packs') AS p
        WHERE jsonb_typeof(p->'code') IS DISTINCT FROM 'string'
          OR jsonb_typeof(p->'quantity') IS DISTINCT FROM 'number'
      ) THEN RAISE EXCEPTION 'Chi tiết quy đổi nhóm % cần từ 1 đến 2.000 dòng mã và số lượng.',sku; END IF;
      -- The group code denotes loose kg. Never accept a client-supplied
      -- factor or round a pack quantity into a different amount of stock.
      WITH requested AS (
        SELECT upper(btrim(value->>'code')) AS code,(value->>'quantity')::numeric AS amount,ordinality
        FROM jsonb_array_elements(item->'packs') WITH ORDINALITY
      ), converted AS (
        SELECT r.*, CASE WHEN r.code=sku THEN item_name ELSE v.name END AS name,
          CASE WHEN r.code=sku THEN 'kg' ELSE v.unit END AS unit,
          CASE WHEN r.code=sku THEN 1 ELSE v.factor END AS factor
        FROM requested r LEFT JOIN public.south_inventory_variants v ON v.code=r.code AND v.group_code=sku
      )
      SELECT count(DISTINCT code)=count(*) AND bool_and(factor IS NOT NULL
          AND amount>0 AND amount<=100000000 AND amount=round(amount,4)
          AND amount*factor=round(amount*factor,4)),
        sum(amount*factor),
        jsonb_agg(jsonb_build_object('code',code,'name',name,'unit',unit,'factor',factor,'quantity',amount)
          ORDER BY ordinality)
      INTO valid_packs,total_kg,details FROM converted;
      IF valid_packs IS DISTINCT FROM true OR total_kg IS DISTINCT FROM qty THEN
        RAISE EXCEPTION 'Kiểm tra mã quy cách, số lượng và tổng kg quy đổi của nhóm %. Không được trùng mã hoặc vượt 4 chữ số thập phân.',sku;
      END IF;
    END IF;

    -- Keep zero-delta counts as evidence of the observed stock level.
    INSERT INTO public.south_inventory_movements (document_id, code, balance_before, delta, balance_after, packs)
    VALUES (v_doc, sku, previous, updated - previous, updated, details);
  END LOOP;
  RETURN jsonb_build_object('id', v_doc, 'replayed', false, 'lines', v_lines);
END $core$;
REVOKE ALL ON FUNCTION private.south_inventory_post_core(jsonb,uuid,text) FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.rpc_south_inventory_post(p_input jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $post$
DECLARE actor public.profiles%ROWTYPE;
BEGIN
  actor := public.require_authenticated_profile();
  IF actor.role IS NULL OR actor.role NOT IN ('admin','accounting') OR p_input->>'kind'='opening' THEN
    RAISE EXCEPTION 'Bạn không có quyền ghi phiếu này vào kho miền Nam.' USING ERRCODE='42501';
  END IF;
  RETURN private.south_inventory_post_core(p_input,actor.auth_user_id,
    coalesce(nullif(btrim(actor.display_name),''),actor.username));
END $post$;

CREATE FUNCTION public.rpc_south_inventory_window(p_filters jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $window$
DECLARE
  actor public.profiles%ROWTYPE;
  v_mode text := coalesce(p_filters->>'mode','stock');
  needle text := lower(btrim(coalesce(p_filters->>'search','')));
  group_matches text[];
  v_offset integer;
  v_limit integer;
  start_date date;
  end_date date;
  start_at timestamptz;
  end_at timestamptz;
  result_rows jsonb;
  summary jsonb;
  n bigint;
  revision text;
BEGIN
  actor := public.require_authenticated_profile();
  IF actor.role IS NULL OR actor.role NOT IN ('admin','accounting') THEN
    RAISE EXCEPTION 'Chỉ quản trị viên và kế toán được xem kho miền Nam.' USING ERRCODE='42501';
  END IF;
  IF jsonb_typeof(p_filters) IS DISTINCT FROM 'object' OR octet_length(p_filters::text) > 1000000
    OR v_mode NOT IN ('stock','history','report','preview','catalog') OR length(needle) > 160
    OR coalesce(p_filters->>'offset','0') !~ '^[0-9]{1,9}$'
    OR coalesce(p_filters->>'limit','30') !~ '^[0-9]{1,3}$' THEN
    RAISE EXCEPTION 'Bộ lọc kho miền Nam không hợp lệ.';
  END IF;
  v_offset := coalesce((p_filters->>'offset')::integer,0);
  v_limit := coalesce((p_filters->>'limit')::integer,30);
  IF v_limit NOT BETWEEN 1 AND 200 THEN RAISE EXCEPTION 'Mỗi trang cần từ 1 tới 200 dòng.'; END IF;
  IF v_mode IN ('history','report') THEN
    IF coalesce(nullif(p_filters->>'from',''),'2000-01-01') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      OR coalesce(nullif(p_filters->>'to',''),'2000-01-01') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
      RAISE EXCEPTION 'Ngày lọc kho không hợp lệ.';
    END IF;
    BEGIN
      start_date := nullif(p_filters->>'from','')::date;
      end_date := nullif(p_filters->>'to','')::date;
    EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
      RAISE EXCEPTION 'Ngày lọc kho không hợp lệ.';
    END;
    IF start_date > end_date THEN RAISE EXCEPTION 'Ngày bắt đầu phải trước hoặc bằng ngày kết thúc.'; END IF;
    start_at := coalesce(start_date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh','-infinity'::timestamptz);
    end_at := coalesce((end_date+1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh','infinity'::timestamptz);
  END IF;
  SELECT coalesce(max(m.id),0)::text INTO revision FROM public.south_inventory_movements m;

  SELECT jsonb_build_object('products',count(*),'inStock',count(*) FILTER (WHERE quantity>0),
    'outOfStock',count(*) FILTER (WHERE quantity=0),'totalKg',coalesce(sum(quantity),0),
    'variants',(SELECT count(*) FROM public.south_inventory_variants))
  INTO summary FROM public.south_inventory_products;

  IF v_mode IN ('stock','report','history') AND needle<>'' THEN
    SELECT ARRAY(
      SELECT p.code FROM public.south_inventory_products p
      WHERE strpos(lower(p.code),needle)>0 OR strpos(lower(p.name),needle)>0
      UNION
      SELECT v.group_code FROM public.south_inventory_variants v
      WHERE strpos(lower(v.code),needle)>0 OR strpos(lower(v.name),needle)>0
    ) INTO group_matches;
  END IF;

  IF v_mode = 'preview' THEN
    IF jsonb_typeof(p_filters->'codes') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'Cần danh sách mã sản phẩm để đối chiếu.';
    END IF;
    IF jsonb_array_length(p_filters->'codes') > 2000 OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_filters->'codes') x
      WHERE jsonb_typeof(x) <> 'string' OR length(btrim(x #>> '{}')) NOT BETWEEN 1 AND 64
    ) THEN RAISE EXCEPTION 'Cần tối đa 2.000 mã sản phẩm hợp lệ để đối chiếu.'; END IF;
    SELECT jsonb_agg(r ORDER BY r.code), count(*) INTO result_rows, n FROM (
      SELECT p.code, p.name, p.unit, p.quantity, p.updated_at AS "updatedAt"
      FROM public.south_inventory_products p
      WHERE p.code IN (SELECT upper(btrim(value)) FROM jsonb_array_elements_text(p_filters->'codes'))
    ) r;
  ELSIF v_mode = 'catalog' THEN
    WITH catalog AS (
      SELECT v.code,v.name,v.unit,v.factor,p.code AS "groupCode",p.name AS "groupName",p.quantity
      FROM public.south_inventory_variants v JOIN public.south_inventory_products p ON v.group_code=p.code
      WHERE needle='' OR strpos(lower(p.code),needle)>0 OR strpos(lower(p.name),needle)>0
        OR strpos(lower(v.code),needle)>0 OR strpos(lower(v.name),needle)>0
    ), page AS (
      SELECT * FROM catalog ORDER BY code LIMIT v_limit OFFSET v_offset
    )
    SELECT jsonb_agg(r ORDER BY r.code), (SELECT count(*) FROM catalog)
    INTO result_rows,n FROM page r;
  ELSIF v_mode = 'history' THEN
    WITH matches AS (
      SELECT m.id FROM public.south_inventory_movements m
      JOIN public.south_inventory_documents d ON d.id=m.document_id
      WHERE d.created_at >= start_at AND d.created_at < end_at
        AND (group_matches IS NULL OR m.code=ANY(group_matches))
    ), page AS (
      SELECT id FROM matches ORDER BY id DESC LIMIT v_limit OFFSET v_offset
    ), details AS (
      SELECT m.id, m.document_id AS "documentId", p.code, p.name, p.unit, d.kind, d.source,
        m.balance_before AS "before", m.delta, m.balance_after AS "after", m.packs, d.note,
        d.created_at AS "createdAt", d.actor_name AS actor
      FROM page JOIN public.south_inventory_movements m ON m.id=page.id
      JOIN public.south_inventory_documents d ON d.id=m.document_id
      JOIN public.south_inventory_products p ON p.code=m.code
    )
    SELECT jsonb_agg(r ORDER BY r.id DESC), (SELECT count(*) FROM matches)
    INTO result_rows,n FROM details r;
  ELSE
    SELECT count(*) INTO n FROM public.south_inventory_products p
    WHERE group_matches IS NULL OR p.code=ANY(group_matches);
    IF v_mode = 'stock' THEN
      SELECT jsonb_agg(r ORDER BY r.code) INTO result_rows FROM (
        SELECT p.code,p.name,p.unit,p.quantity,p.updated_at AS "updatedAt"
        FROM public.south_inventory_products p
        WHERE group_matches IS NULL OR p.code=ANY(group_matches)
        ORDER BY p.code LIMIT v_limit OFFSET v_offset
      ) r;
    ELSE
      -- Page the catalogue first so dormant products stay visible. Counts
      -- contribute their signed adjustment and never inflate receipt totals.
      WITH page AS (
        SELECT p.code, p.name, p.unit FROM public.south_inventory_products p
        WHERE group_matches IS NULL OR p.code=ANY(group_matches)
        ORDER BY p.code LIMIT v_limit OFFSET v_offset
      ), totals AS (
        SELECT m.code, sum(m.delta) FILTER (WHERE d.created_at < start_at OR d.kind='opening') AS opening,
          sum(m.delta) FILTER (WHERE d.created_at >= start_at AND d.kind='receipt') AS receipts,
          -sum(m.delta) FILTER (WHERE d.created_at >= start_at AND d.kind='issue') AS issues,
          sum(m.delta) FILTER (WHERE d.created_at >= start_at AND d.kind='count') AS adjustment,
          sum(m.delta) AS closing
        FROM page p JOIN public.south_inventory_movements m ON m.code=p.code
        JOIN public.south_inventory_documents d ON d.id=m.document_id
        WHERE d.created_at < end_at GROUP BY m.code
      )
      SELECT jsonb_agg(jsonb_build_object('code',p.code,'name',p.name,'unit',p.unit,
        'opening',coalesce(t.opening,0),'receipts',coalesce(t.receipts,0),'issues',coalesce(t.issues,0),
        'adjustment',coalesce(t.adjustment,0),'closing',coalesce(t.closing,0)) ORDER BY p.code)
      INTO result_rows FROM page p LEFT JOIN totals t ON t.code=p.code;
    END IF;
  END IF;
  RETURN jsonb_build_object('rows',coalesce(result_rows,'[]'::jsonb),'total',n,'revision',revision,'summary',summary);
END $window$;

REVOKE ALL ON FUNCTION public.rpc_south_inventory_post(jsonb), public.rpc_south_inventory_window(jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_south_inventory_post(jsonb), public.rpc_south_inventory_window(jsonb)
  TO authenticated;
INSERT INTO public.schema_migrations(version,description)
VALUES ('0147','Independent southern warehouse catalogue, atomic postings and period reports');
NOTIFY pgrst,'reload schema';
COMMIT;
