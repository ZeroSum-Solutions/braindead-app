-- The tenant stop and the sends it holds (docs/requirements/agents.md G-28, delivery.md D-12).
-- The stop, every step that queues agent work and the worker's dispatch decision take one per-tenant
-- advisory lock (exclusive for the stop, shared for the rest), so each send is on one side of it.

CREATE TABLE public.agent_stops (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenants(tenant_id),
  -- Counts stops and resumes. A resume names the revision its owner saw.
  revision integer NOT NULL CONSTRAINT agent_stops_revision CHECK (revision >= 1),
  stopped boolean NOT NULL,
  stopped_at timestamptz NOT NULL,
  stopped_by uuid NOT NULL,
  note text CONSTRAINT agent_stops_note_length CHECK (char_length(note) BETWEEN 1 AND 500),
  resumed_at timestamptz,
  resumed_by uuid,
  CONSTRAINT agent_stops_state CHECK (stopped = (resumed_at IS NULL) AND (resumed_at IS NULL) = (resumed_by IS NULL))
);

-- One row per agent-requested message that a stop caught before its provider call was committed.
-- While `decision` is null nothing sends it. Only a later stop reopens a released row.
CREATE TABLE public.agent_send_holds (
  tenant_id uuid NOT NULL REFERENCES public.tenants(tenant_id),
  message_id uuid NOT NULL,
  -- The action that queued it. Not its outbox row: the worker locks those while it ingests, and a stop must not wait.
  action_id uuid NOT NULL,
  held_at timestamptz NOT NULL,
  decision text CONSTRAINT agent_send_holds_decision CHECK (decision IN ('released', 'discarded')),
  decided_at timestamptz,
  decided_by uuid,
  PRIMARY KEY (tenant_id, message_id),
  CONSTRAINT agent_send_holds_action UNIQUE (tenant_id, action_id),
  FOREIGN KEY (tenant_id, action_id) REFERENCES public.actions(tenant_id, id),
  CONSTRAINT agent_send_holds_decided CHECK
    ((decision IS NULL) = (decided_at IS NULL) AND (decision IS NULL) = (decided_by IS NULL))
);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['agent_stops', 'agent_send_holds'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_scope ON public.%I TO authenticated
      USING (tenant_id = nullif((SELECT current_setting('app.tenant_id', true)), '')::uuid)
      WITH CHECK (tenant_id = nullif((SELECT current_setting('app.tenant_id', true)), '')::uuid)$p$, t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, authenticated, service_role', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM anon', t);
    END IF;
    -- The delivery worker and the schedulers only read a stop; members write it through their own session.
    EXECUTE format('GRANT SELECT ON public.%I TO service_role', t);
    EXECUTE format('GRANT SELECT, INSERT ON public.%I TO authenticated', t);
  END LOOP;
END $$;
GRANT UPDATE (revision, stopped, stopped_at, stopped_by, note, resumed_at, resumed_by) ON public.agent_stops TO authenticated;
GRANT UPDATE (held_at, decision, decided_at, decided_by) ON public.agent_send_holds TO authenticated;
