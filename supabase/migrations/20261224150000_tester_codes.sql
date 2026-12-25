-- Tester codes (docs/requirements/plans.md PL-29). One invited person gives their own new company 14 days of Solo.
-- A global service table, not a tenant table: a code exists before any tenant redeems it. The runtime role has no
-- grant on it and reaches it only through redeem_tester_code. The table holds the SHA-256 of a code, never the code.
CREATE TABLE public.tester_codes (
  id uuid PRIMARY KEY,
  code_hash text NOT NULL CONSTRAINT tester_codes_hash CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  -- The one person who may redeem it, spelled as tenant_members spells an email. Cleared when the code is used or revoked.
  bound_email text CONSTRAINT tester_codes_email
    CHECK (char_length(bound_email) BETWEEN 3 AND 254 AND bound_email = lower(bound_email)),
  batch text NOT NULL CONSTRAINT tester_codes_batch CHECK (batch ~ '^[a-z0-9][a-z0-9-]{0,59}$'),
  expires_at timestamptz NOT NULL,
  approved_by text NOT NULL CONSTRAINT tester_codes_approved_by
    CHECK (char_length(approved_by) BETWEEN 1 AND 80 AND approved_by = btrim(approved_by)),
  created_by text NOT NULL CONSTRAINT tester_codes_created_by
    CHECK (char_length(created_by) BETWEEN 1 AND 80 AND created_by = btrim(created_by)),
  created_at timestamptz NOT NULL,
  redeemed_at timestamptz,
  -- Null again only when the tenant itself is deleted: redeemed_at keeps the code used.
  redeemed_by_tenant uuid REFERENCES public.tenants(tenant_id) ON DELETE SET NULL,
  revoked_at timestamptz,
  revoked_by text CONSTRAINT tester_codes_revoked_by
    CHECK (char_length(revoked_by) BETWEEN 1 AND 80 AND revoked_by = btrim(revoked_by)),
  CONSTRAINT tester_codes_expiry CHECK (expires_at > created_at),
  CONSTRAINT tester_codes_one_end CHECK (redeemed_at IS NULL OR revoked_at IS NULL),
  CONSTRAINT tester_codes_redeemed CHECK (redeemed_by_tenant IS NULL OR redeemed_at IS NOT NULL),
  CONSTRAINT tester_codes_revoked CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  CONSTRAINT tester_codes_email_erased CHECK (bound_email IS NULL OR (redeemed_at IS NULL AND revoked_at IS NULL))
);
CREATE UNIQUE INDEX tester_codes_hash_once ON public.tester_codes (code_hash);
-- An address has at most one open code, and a tenant redeems at most one code, ever.
CREATE UNIQUE INDEX tester_codes_one_open ON public.tester_codes (bound_email) WHERE bound_email IS NOT NULL;
CREATE UNIQUE INDEX tester_codes_tenant_once ON public.tester_codes (redeemed_by_tenant) WHERE redeemed_by_tenant IS NOT NULL;

-- A used or revoked code stays so, and what was approved never changes. The email can only be cleared.
CREATE FUNCTION public.tester_codes_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'A tester code is never deleted' USING ERRCODE = '23514', CONSTRAINT = 'tester_codes_guard';
  END IF;
  IF (NEW.id, NEW.code_hash, NEW.batch, NEW.expires_at, NEW.approved_by, NEW.created_by, NEW.created_at)
      IS DISTINCT FROM (OLD.id, OLD.code_hash, OLD.batch, OLD.expires_at, OLD.approved_by, OLD.created_by, OLD.created_at)
    OR (NEW.bound_email IS NOT NULL AND NEW.bound_email IS DISTINCT FROM OLD.bound_email)
    OR (OLD.redeemed_at IS NOT NULL AND NEW.redeemed_at IS DISTINCT FROM OLD.redeemed_at)
    OR (OLD.redeemed_at IS NOT NULL AND NEW.redeemed_by_tenant IS NOT NULL
      AND NEW.redeemed_by_tenant IS DISTINCT FROM OLD.redeemed_by_tenant)
    OR (OLD.revoked_at IS NOT NULL AND (NEW.revoked_at, NEW.revoked_by) IS DISTINCT FROM (OLD.revoked_at, OLD.revoked_by)) THEN
    RAISE EXCEPTION 'A tester code can only be redeemed, revoked or have its email erased, once'
      USING ERRCODE = '23514', CONSTRAINT = 'tester_codes_guard';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tester_codes_guard BEFORE UPDATE OR DELETE ON public.tester_codes
  FOR EACH ROW EXECUTE FUNCTION public.tester_codes_guard();

-- Tells a tester grant from an operator's (PL-21): set for a tester grant only, which always has an end.
ALTER TABLE public.tenant_plans
  ADD COLUMN tester_code_id uuid REFERENCES public.tester_codes(id),
  ADD CONSTRAINT tenant_plans_tester_grant
    CHECK (tester_code_id IS NULL OR (granted_plan IS NOT NULL AND granted_until IS NOT NULL));
CREATE UNIQUE INDEX tenant_plans_tester_code ON public.tenant_plans (tester_code_id) WHERE tester_code_id IS NOT NULL;
REVOKE INSERT (tester_code_id) ON public.tenant_plans FROM PUBLIC, authenticated;
REVOKE UPDATE (tester_code_id) ON public.tenant_plans FROM PUBLIC, authenticated;

ALTER TABLE public.tester_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tester_codes FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.tester_codes FROM PUBLIC, authenticated, service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
    REVOKE ALL ON public.tester_codes FROM anon;
  END IF;
END $$;
-- The operator script issues, lists and revokes codes and erases emails. It cannot redeem one.
GRANT SELECT ON public.tester_codes TO service_role;
GRANT INSERT (id, code_hash, bound_email, batch, expires_at, approved_by, created_by, created_at) ON public.tester_codes TO service_role;
GRANT UPDATE (bound_email, revoked_at, revoked_by) ON public.tester_codes TO service_role;

-- What redeem_tester_code reaches as zs_dispatcher (20261017160000): every code, but it can only hand one to the
-- tenant in context; and, of that tenant alone, the owner rows, the plan record's grant columns and the open Checkouts.
GRANT SELECT (id, code_hash, bound_email, batch, expires_at, redeemed_at, redeemed_by_tenant, revoked_at),
  UPDATE (redeemed_at, redeemed_by_tenant, bound_email) ON public.tester_codes TO zs_dispatcher;
CREATE POLICY tester_code_find ON public.tester_codes FOR SELECT TO zs_dispatcher USING (true);
CREATE POLICY tester_code_redeem ON public.tester_codes FOR UPDATE TO zs_dispatcher USING (true)
  WITH CHECK (redeemed_by_tenant = nullif((SELECT current_setting('app.tenant_id',true)),'')::uuid);
GRANT SELECT (tenant_id, user_id, role, email) ON public.tenant_members TO zs_dispatcher;
GRANT SELECT (tenant_id, status, created_at) ON public.plan_checkouts TO zs_dispatcher;
GRANT SELECT (tenant_id, plan, status, read_only_after, free_tier, granted_plan, granted_until),
  UPDATE (granted_plan, granted_until, grant_note, granted_at, granted_by, tester_code_id, updated_at)
  ON public.tenant_plans TO zs_dispatcher;
ALTER POLICY tenant_scope ON public.tenant_members TO authenticated, zs_dispatcher;
ALTER POLICY tenant_scope ON public.plan_checkouts TO authenticated, zs_dispatcher;
ALTER POLICY tenant_scope ON public.tenant_plans TO authenticated, zs_dispatcher;

-- PL-29: the only way a code is redeemed. It decides the plan (Solo) and the 14 days itself and returns an outcome:
-- 'granted' with the code's row and the end, or a refusal that wrote nothing. What it says about the tenant
-- (already_redeemed, not_free, checkout_open) comes before the code is looked at, so it never tells anything about a
-- code; an unknown, expired, revoked or used code and another person's code are all 'invalid'.
-- p_now is the caller's clock, as in record_action_and_event, so EXECUTE is refused to every caller but the API
-- runtime login (the rate_limit_take check, 20261020400000): a Data API user cannot pick the time or the actor.
CREATE FUNCTION public.redeem_tester_code(p_tenant uuid, p_actor uuid, p_code_hash text, p_now timestamptz)
RETURNS TABLE (outcome text, code_id uuid, granted_until timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  -- 14 times 24 hours: an interval of days would follow the session's time zone across a clock change.
  v_until timestamptz := p_now + interval '336 hours';
  v_email text;
  v_code record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = session_user
      AND r.rolcanlogin AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication)
      AND EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid AND m.roleid = 'authenticated'::regrole)
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid AND m.roleid <> 'authenticated'::regrole))
    OR coalesce(current_setting('request.jwt.claims', true), '') <> ''
    OR coalesce(current_setting('request.jwt.claim.sub', true), '') <> '' THEN
    RAISE EXCEPTION 'redeem_tester_code is for the API runtime login only' USING ERRCODE = '42501';
  END IF;
  IF p_tenant IS NULL OR p_tenant IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'Tester code tenant context mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_now IS NULL OR NOT isfinite(p_now) THEN
    RAISE EXCEPTION 'redeem_tester_code needs a time' USING ERRCODE = '22023';
  END IF;
  -- The verified email: only the service role writes user_id, from a real login.
  SELECT m.email INTO v_email FROM public.tenant_members m
   WHERE m.tenant_id = p_tenant AND m.user_id = p_actor AND m.role = 'owner';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Only an owner redeems a tester code' USING ERRCODE = '42501';
  END IF;
  -- The plan lock of PL-8. The dispatcher already holds it and read p_now after it.
  PERFORM pg_advisory_xact_lock(hashtextextended('plan:' || p_tenant::text, 0));

  IF EXISTS (SELECT 1 FROM public.tester_codes c WHERE c.redeemed_by_tenant = p_tenant) THEN
    RETURN QUERY SELECT 'already_redeemed'::text, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  -- Standing Free (PL-27, planStanding): a self-signed-up tenant with no grant and no subscription in force.
  IF NOT EXISTS (SELECT 1 FROM public.tenant_plans p WHERE p.tenant_id = p_tenant AND p.free_tier
      AND (p.granted_plan IS NULL OR p.granted_until <= p_now)
      AND (p.plan IS NULL OR p.status NOT IN ('trialing', 'active', 'past_due') OR p.read_only_after <= p_now)) THEN
    RETURN QUERY SELECT 'not_free'::text, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  -- PL-4: a Checkout can be paid for one hour.
  IF EXISTS (SELECT 1 FROM public.plan_checkouts k WHERE k.tenant_id = p_tenant AND k.status = 'pending'
      AND k.created_at > p_now - interval '1 hour') THEN
    RETURN QUERY SELECT 'checkout_open'::text, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;

  -- One statement finds and uses the code: a second redemption waits here, then finds it used.
  UPDATE public.tester_codes c SET redeemed_at = p_now, redeemed_by_tenant = p_tenant, bound_email = NULL
   WHERE c.code_hash = p_code_hash AND c.bound_email = v_email
     AND c.redeemed_at IS NULL AND c.revoked_at IS NULL AND c.expires_at > p_now
  RETURNING c.id, c.batch INTO v_code;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  UPDATE public.tenant_plans p SET granted_plan = 'solo', granted_until = v_until, grant_note = 'tester code ' || v_code.id,
      granted_at = p_now, granted_by = v_code.batch, tester_code_id = v_code.id, updated_at = p_now
   WHERE p.tenant_id = p_tenant;
  RETURN QUERY SELECT 'granted'::text, v_code.id::uuid, v_until;
END $$;

-- Owners as every function: the invoker trigger with zs_function_owner (20261018090000), the definer with
-- zs_dispatcher (20261017160000). CREATE only for the transfer.
REVOKE ALL ON FUNCTION public.tester_codes_guard() FROM PUBLIC, authenticated, service_role;
REVOKE ALL ON FUNCTION public.redeem_tester_code(uuid, uuid, text, timestamptz) FROM PUBLIC, authenticated, service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
    REVOKE ALL ON FUNCTION public.tester_codes_guard() FROM anon;
    REVOKE ALL ON FUNCTION public.redeem_tester_code(uuid, uuid, text, timestamptz) FROM anon;
  END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.redeem_tester_code(uuid, uuid, text, timestamptz) TO authenticated;
GRANT CREATE ON SCHEMA public TO zs_function_owner;
ALTER FUNCTION public.tester_codes_guard() OWNER TO zs_function_owner;
REVOKE CREATE ON SCHEMA public FROM zs_function_owner;
GRANT CREATE ON SCHEMA public TO zs_dispatcher;
ALTER FUNCTION public.redeem_tester_code(uuid, uuid, text, timestamptz) OWNER TO zs_dispatcher;
REVOKE CREATE ON SCHEMA public FROM zs_dispatcher;
