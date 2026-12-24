-- When each member last opened the briefing on Home (docs/requirements/inbox-home.md H-10). No customer data.

CREATE TABLE public.home_briefings (
  tenant_id uuid NOT NULL REFERENCES public.tenants(tenant_id),
  member_id uuid NOT NULL,
  opened_at timestamptz NOT NULL,
  -- Where the opened briefing starts: when the one before it was opened.
  covers_from timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, member_id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES public.tenant_members(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT home_briefings_order CHECK (covers_from < opened_at)
);

ALTER TABLE public.home_briefings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.home_briefings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON public.home_briefings TO authenticated
  USING (tenant_id = nullif((SELECT current_setting('app.tenant_id', true)), '')::uuid)
  WITH CHECK (tenant_id = nullif((SELECT current_setting('app.tenant_id', true)), '')::uuid);
REVOKE ALL ON public.home_briefings FROM PUBLIC, authenticated, service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.home_briefings FROM anon;
  END IF;
END $$;
GRANT SELECT, INSERT ON public.home_briefings TO authenticated;
GRANT UPDATE (opened_at, covers_from) ON public.home_briefings TO authenticated;
GRANT SELECT ON public.home_briefings TO service_role;
