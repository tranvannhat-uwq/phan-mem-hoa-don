BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='15s';

DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.retention_control
      WHERE id AND expected_trigger_hash=public.p107_trigger_fingerprint()) THEN
    RAISE EXCEPTION '0159: retention trigger set changed';
  END IF;
END $guard$;

-- The Auth API owns login changes. Keep the linked profile in the same transaction,
-- even if the browser closes before saving the remaining employee details.
CREATE FUNCTION private.sync_profile_login() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
  UPDATE public.profiles SET username=lower(NEW.email), updated_at=now()
  WHERE auth_user_id=NEW.id AND NOT is_external AND username IS DISTINCT FROM lower(NEW.email);
  RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION private.sync_profile_login() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER p159_sync_profile_login AFTER UPDATE OF email ON auth.users
FOR EACH ROW WHEN (NEW.email IS DISTINCT FROM OLD.email AND NEW.email IS NOT NULL AND NEW.email <> '')
EXECUTE FUNCTION private.sync_profile_login();

-- Reject stale profile upserts and old web clients that bypass Auth.
CREATE FUNCTION private.check_profile_login() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
  IF NEW.auth_user_id IS NOT NULL AND NOT NEW.is_external
    AND NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id=NEW.auth_user_id
                    AND lower(u.email)=lower(NEW.username)) THEN
    RAISE EXCEPTION 'Tên đăng nhập chưa khớp với tài khoản xác thực. Hãy tải lại trang và sửa lại tên đăng nhập.';
  END IF;
  RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION private.check_profile_login() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER p159_check_profile_login BEFORE UPDATE OF username,auth_user_id,is_external ON public.profiles
FOR EACH ROW WHEN (OLD.username IS DISTINCT FROM NEW.username OR OLD.auth_user_id IS DISTINCT FROM NEW.auth_user_id
                   OR OLD.is_external IS DISTINCT FROM NEW.is_external)
EXECUTE FUNCTION private.check_profile_login();

UPDATE public.retention_control SET expected_trigger_hash=public.p107_trigger_fingerprint() WHERE id;
INSERT INTO public.schema_migrations(version,description)
VALUES ('0159','Synchronize linked login renames from Auth and reject stale profile edits');
COMMIT;
