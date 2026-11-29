BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '45s';

-- The owner uses the integrated SoVie warehouse. Retire the legacy outbound
-- transport while preserving its rows and the original synchronization dates.
DO $preflight$
DECLARE external_enabled boolean; trigger_row record;
BEGIN
  IF to_regclass('private.inventory_sync_settings') IS NOT NULL THEN
    EXECUTE 'SELECT COALESCE(bool_or(enabled),false) FROM private.inventory_sync_settings'
      INTO external_enabled;
    IF external_enabled THEN
      RAISE EXCEPTION '0143: external warehouse integration is active; retirement stopped';
    END IF;
  END IF;
  IF EXISTS(SELECT 1 FROM public.retention_control WHERE id
    AND expected_trigger_hash IS DISTINCT FROM public.p107_trigger_fingerprint()) THEN
    RAISE EXCEPTION '0143: unreviewed retention trigger changes; retirement stopped';
  END IF;
  FOR trigger_row IN
    SELECT tgname,tgfoid FROM pg_trigger
    WHERE (tgrelid='public.orders'::regclass AND tgname='queue_order_for_inventory_sync')
       OR (tgrelid='public.order_items'::regclass AND tgname='queue_returned_item_for_inventory_sync')
  LOOP
    IF trigger_row.tgfoid IS DISTINCT FROM to_regprocedure('private.'||trigger_row.tgname||'()') THEN
      RAISE EXCEPTION '0143: unexpected trigger function for %',trigger_row.tgname;
    END IF;
  END LOOP;
  IF to_regclass('public.inventory_sync_outbox') IS NOT NULL AND EXISTS(
    SELECT 1 FROM pg_trigger WHERE tgrelid=to_regclass('public.inventory_sync_outbox')
      AND NOT tgisinternal AND tgenabled<>'D'
  ) THEN
    RAISE EXCEPTION '0143: outbound queue triggers require review';
  END IF;
END $preflight$;

DROP TRIGGER IF EXISTS queue_order_for_inventory_sync ON public.orders;
DROP TRIGGER IF EXISTS queue_returned_item_for_inventory_sync ON public.order_items;

DO $retire$
BEGIN
  IF to_regclass('public.inventory_sync_outbox') IS NOT NULL THEN
    EXECUTE $update$
      UPDATE public.inventory_sync_outbox
      SET pending=false,
          last_error=concat_ws(E'\n',
            'EXTERNAL_WAREHOUSE_RETIRED_0143: owner uses SoVie integrated inventory; request closed without dispatch.',
            NULLIF(last_error,''))
      WHERE pending
    $update$;
  END IF;
END $retire$;

-- Accept exactly this reviewed trigger change. All other retention checks,
-- integrated inventory triggers, and backup verification continue to apply.
UPDATE public.retention_control
SET expected_trigger_hash=public.p107_trigger_fingerprint()
WHERE id;

INSERT INTO public.schema_migrations(version,description)
VALUES ('0143','Retire obsolete external warehouse queues for integrated SoVie inventory')
ON CONFLICT (version) DO NOTHING;
COMMIT;
