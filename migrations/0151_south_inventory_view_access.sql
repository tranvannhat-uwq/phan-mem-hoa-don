BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='15s';

-- Only admins can insert or update profiles under the existing RLS policies.
-- Existing sales accounts must be explicitly opted in. No warehouse table
-- grants or changes to stock posting, order sync or return policies.
ALTER TABLE public.profiles
  ADD COLUMN can_view_south_inventory boolean NOT NULL DEFAULT false;

DO $install$
DECLARE
  src text;
  anchor text;
BEGIN
  src:=replace(pg_get_functiondef('public.rpc_south_inventory_window(jsonb)'::regprocedure),chr(13),'');
  anchor:=replace($old$IF actor.role IS NULL OR actor.role NOT IN ('admin','accounting') THEN
    RAISE EXCEPTION 'Chỉ quản trị viên và kế toán được xem kho miền Nam.' USING ERRCODE='42501';
  END IF;$old$,chr(13),'');
  IF array_length(string_to_array(src,anchor),1)<>2 OR strpos(src,'public.require_authenticated_profile()')=0 THEN
    RAISE EXCEPTION '0151: unexpected southern warehouse read guard';
  END IF;
  EXECUTE replace(src,anchor,$new$IF (actor.role IN ('admin','accounting')
      OR (actor.role='sale' AND actor.is_external IS FALSE AND actor.can_view_south_inventory
          AND v_mode IN ('stock','catalog'))) IS NOT TRUE THEN
    RAISE EXCEPTION 'Bạn không có quyền xem nội dung này trong Kho Miền Nam.' USING ERRCODE='42501';
  END IF;$new$);

  -- Broadcast changes through the existing employee session check. Only
  -- the caller's own permission is exposed, never a list of other accounts.
  src:=pg_get_functiondef('public.rpc_get_maintenance_status()'::regprocedure);
  anchor:=$old$'can_view_dashboard',$old$;
  IF array_length(string_to_array(src,anchor),1)<>2 THEN
    RAISE EXCEPTION '0151: unexpected session check';
  END IF;
  EXECUTE replace(src,anchor,$new$'can_view_south_inventory', EXISTS (
    SELECT 1 FROM public.profiles p WHERE p.auth_user_id=auth.uid() AND p.is_active
      AND (p.role IN ('admin','accounting') OR
        (p.role='sale' AND p.is_external IS FALSE AND p.can_view_south_inventory))
  ), $new$||anchor);
END $install$;

INSERT INTO public.schema_migrations(version,description)
VALUES ('0151','Allow opted-in sales staff to read southern stock and packaging only');
NOTIFY pgrst,'reload schema';
COMMIT;
