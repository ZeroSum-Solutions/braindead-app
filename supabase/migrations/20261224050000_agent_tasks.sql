-- Seats and durable tasks (docs/requirements/agents.md G-23..G-27).
-- One row is one typed piece of work for one seat. It moves queued -> claimed (under a lease) ->
-- done, failed, cancelled or waiting_approval, or back to queued. A closed task never changes again.
-- input and result hold record IDs, counts and fixed words only, never a customer's text.

CREATE TABLE public.agent_tasks (
  tenant_id uuid NOT NULL REFERENCES public.tenants(tenant_id),
  id uuid NOT NULL,
  seat text NOT NULL,
  task_type text NOT NULL,
  input jsonb NOT NULL
    CONSTRAINT agent_tasks_input_object CHECK (jsonb_typeof(input) = 'object' AND octet_length(input::text) <= 2000),
  status text NOT NULL DEFAULT 'queued' CONSTRAINT agent_tasks_status CHECK
    (status IN ('queued', 'claimed', 'waiting_approval', 'done', 'failed', 'cancelled')),
  -- The seat principal that queued it, and the member it acts for (null for the seat's own work).
  requested_by uuid NOT NULL,
  on_behalf_of uuid,
  -- How often it was claimed. Every step of one claim names this number (G-25).
  attempts integer NOT NULL DEFAULT 0 CONSTRAINT agent_tasks_attempts CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL,
  lease_token uuid,
  lease_expires_at timestamptz,
  approval_id uuid,
  -- G-26: how often each failure type happened, and the last one.
  failure_counts jsonb NOT NULL DEFAULT '{}'::jsonb
    CONSTRAINT agent_tasks_failure_counts CHECK (jsonb_typeof(failure_counts) = 'object' AND octet_length(failure_counts::text) <= 1000),
  last_failure text CONSTRAINT agent_tasks_last_failure CHECK (last_failure IN
    ('lease_expired', 'worker_error', 'model_error', 'model_invalid', 'limit_reached', 'input_gone', 'refused')),
  result jsonb CONSTRAINT agent_tasks_result_object CHECK (jsonb_typeof(result) = 'object' AND octet_length(result::text) <= 4000),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, approval_id) REFERENCES public.approvals(tenant_id, id),
  -- G-23: a type belongs to one seat; a new pair needs a revision of agents.md and a migration.
  CONSTRAINT agent_tasks_seat_type CHECK ((seat, task_type) IN
    (('assistant', 'booking_reply'), ('assistant', 'order_reply'), ('assistant', 'inquiry_followup_run'))),
  -- G-27: delegated work names the member who asked.
  CONSTRAINT agent_tasks_delegated CHECK (task_type = 'inquiry_followup_run' OR on_behalf_of IS NOT NULL),
  CONSTRAINT agent_tasks_lease_state CHECK ((status = 'claimed') = (lease_token IS NOT NULL)
    AND (status = 'claimed') = (lease_expires_at IS NOT NULL) AND (status <> 'claimed' OR attempts > 0)),
  CONSTRAINT agent_tasks_approval_state CHECK (CASE status WHEN 'waiting_approval' THEN approval_id IS NOT NULL
    WHEN 'done' THEN true WHEN 'cancelled' THEN true ELSE approval_id IS NULL END),
  CONSTRAINT agent_tasks_final_state CHECK ((status IN ('done', 'failed', 'cancelled')) = (finished_at IS NOT NULL)
    AND (status <> 'failed' OR last_failure IS NOT NULL) AND (status = 'done' OR result IS NULL))
);
-- One approval answers one task.
CREATE UNIQUE INDEX agent_tasks_approval ON public.agent_tasks (tenant_id, approval_id) WHERE approval_id IS NOT NULL;
CREATE INDEX agent_tasks_due ON public.agent_tasks (next_attempt_at, id) WHERE status = 'queued';
CREATE INDEX agent_tasks_leased ON public.agent_tasks (lease_expires_at, id) WHERE status = 'claimed';
CREATE INDEX agent_tasks_waiting ON public.agent_tasks (updated_at, id) WHERE status = 'waiting_approval';

-- G-24: only the stated moves, for every role. What a task is never changes, each claim adds one
-- attempt, nothing else does, and a closed task stays closed.
CREATE FUNCTION public.agent_tasks_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE prior text := CASE TG_OP WHEN 'INSERT' THEN 'none' ELSE OLD.status END;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'queued' AND NEW.attempts = 0 AND NEW.last_failure IS NULL AND NEW.failure_counts = '{}'::jsonb THEN RETURN NEW; END IF;
  ELSIF (OLD.status, NEW.status) IN (('queued', 'claimed'), ('queued', 'cancelled'),
      ('claimed', 'queued'), ('claimed', 'waiting_approval'), ('claimed', 'done'), ('claimed', 'failed'), ('claimed', 'cancelled'),
      ('waiting_approval', 'done'), ('waiting_approval', 'cancelled'))
    AND NEW.attempts = OLD.attempts + (NEW.status = 'claimed')::int
    AND (NEW.approval_id IS NOT DISTINCT FROM OLD.approval_id OR NEW.status = 'waiting_approval')
    AND (NEW.tenant_id, NEW.id, NEW.seat, NEW.task_type, NEW.input, NEW.requested_by, NEW.created_at)
      = (OLD.tenant_id, OLD.id, OLD.seat, OLD.task_type, OLD.input, OLD.requested_by, OLD.created_at)
    AND NEW.on_behalf_of IS NOT DISTINCT FROM OLD.on_behalf_of THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'A task cannot move from % to % this way', prior, NEW.status
    USING ERRCODE = 'check_violation', SCHEMA = 'public', TABLE = 'agent_tasks', CONSTRAINT = 'agent_tasks_guard';
END $$;
CREATE TRIGGER agent_tasks_guard
  BEFORE INSERT OR UPDATE ON public.agent_tasks
  FOR EACH ROW EXECUTE FUNCTION public.agent_tasks_guard();
REVOKE ALL ON FUNCTION public.agent_tasks_guard() FROM PUBLIC, authenticated, service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.agent_tasks_guard() FROM anon;
  END IF;
END $$;
-- Same owner as every invoker function (20261018090000); CREATE only for the transfer.
GRANT CREATE ON SCHEMA public TO zs_function_owner;
ALTER FUNCTION public.agent_tasks_guard() OWNER TO zs_function_owner;
REVOKE CREATE ON SCHEMA public FROM zs_function_owner;

ALTER TABLE public.agent_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON public.agent_tasks TO authenticated
  USING (tenant_id = nullif((SELECT current_setting('app.tenant_id', true)), '')::uuid)
  WITH CHECK (tenant_id = nullif((SELECT current_setting('app.tenant_id', true)), '')::uuid);
REVOKE ALL ON public.agent_tasks FROM PUBLIC, authenticated, service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.agent_tasks FROM anon;
  END IF;
END $$;
-- The scheduler only finds work across tenants with the service role; every change runs as a seat (G-23).
GRANT SELECT ON public.agent_tasks TO service_role;
GRANT SELECT, INSERT ON public.agent_tasks TO authenticated;
GRANT UPDATE (status, attempts, next_attempt_at, lease_token, lease_expires_at, approval_id, failure_counts, last_failure,
  result, updated_at, finished_at) ON public.agent_tasks TO authenticated;
