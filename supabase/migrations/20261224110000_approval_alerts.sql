-- Push alerts for waiting approvals (docs/requirements/approvals.md A-18, A-19).

-- One phone that asked for alerts. The endpoint and its keys are the browser's push subscription.
CREATE TABLE public.alert_devices (
  tenant_id uuid NOT NULL REFERENCES public.tenants(tenant_id),
  -- Derives from the tenant and the endpoint, so one phone is one row.
  id uuid NOT NULL,
  member_id uuid NOT NULL,
  endpoint text NOT NULL CONSTRAINT alert_devices_endpoint CHECK (endpoint ~ '^https://' AND char_length(endpoint) <= 1000),
  p256dh text NOT NULL CONSTRAINT alert_devices_p256dh CHECK (p256dh ~ '^[A-Za-z0-9_-]{87}$'),
  auth text NOT NULL CONSTRAINT alert_devices_auth CHECK (auth ~ '^[A-Za-z0-9_-]{22}$'),
  -- Only what is requested from here on is alerted.
  enabled_at timestamptz NOT NULL,
  -- The last time the worker claimed a message for this device. Paces it, and decides between two workers.
  last_message_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  -- A removed member's phones go with the member.
  FOREIGN KEY (tenant_id, member_id) REFERENCES public.tenant_members(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX alert_devices_member ON public.alert_devices (tenant_id, member_id, enabled_at DESC);

-- One alert about one approval to one device, committed before the push service is called.
CREATE TABLE public.approval_alerts (
  tenant_id uuid NOT NULL REFERENCES public.tenants(tenant_id),
  approval_id uuid NOT NULL,
  device_id uuid NOT NULL,
  -- `sending` with no later state means that the outcome is not known: it is never sent again.
  state text NOT NULL DEFAULT 'sending' CONSTRAINT approval_alerts_state CHECK (state IN ('sending', 'sent', 'refused')),
  attempts smallint NOT NULL DEFAULT 1 CONSTRAINT approval_alerts_attempts CHECK (attempts BETWEEN 1 AND 3),
  claimed_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, approval_id, device_id),
  FOREIGN KEY (tenant_id, approval_id) REFERENCES public.approvals(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, device_id) REFERENCES public.alert_devices(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX approval_alerts_device ON public.approval_alerts (tenant_id, device_id);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['alert_devices', 'approval_alerts'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_scope ON public.%I TO authenticated
      USING (tenant_id = nullif((SELECT current_setting('app.tenant_id', true)), '')::uuid)
      WITH CHECK (tenant_id = nullif((SELECT current_setting('app.tenant_id', true)), '')::uuid)$p$, t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, authenticated, service_role', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM anon', t);
    END IF;
    EXECUTE format('GRANT SELECT, INSERT ON public.%I TO authenticated', t);
  END LOOP;
END $$;
GRANT UPDATE (member_id, p256dh, auth, enabled_at, last_message_at), DELETE ON public.alert_devices TO authenticated;
GRANT UPDATE (state, attempts, claimed_at) ON public.approval_alerts TO authenticated;
-- The worker's service role only finds the tenants that have something to send. It cannot read an endpoint or a key.
GRANT SELECT (tenant_id, id, member_id, enabled_at, last_message_at) ON public.alert_devices TO service_role;
GRANT SELECT ON public.approval_alerts TO service_role;
