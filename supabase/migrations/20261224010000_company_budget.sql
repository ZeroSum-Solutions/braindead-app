-- One model budget per company (agents.md G-22). Its amount follows the plan standing in code, and what
-- it has spent is the sum of the rows that already exist, so there is no new table and nothing to drift.

-- A run can stop because all agents of the company together reached the budget.
ALTER TABLE public.agent_runs DROP CONSTRAINT agent_runs_stop_reason;
ALTER TABLE public.agent_runs ADD CONSTRAINT agent_runs_stop_reason CHECK (stop_reason IN
  ('global_killed', 'disabled', 'tenant_killed', 'quiet_hours', 'daily_cap', 'cost_cap', 'stalled', 'company_budget'));

-- The same reason for a browser task run, whose steps count against the same budget (browser-tasks.md BT-9).
ALTER TABLE public.browser_runs DROP CONSTRAINT browser_runs_stop_reason;
ALTER TABLE public.browser_runs ADD CONSTRAINT browser_runs_stop_reason CHECK (stop_reason IN
  ('origin_denied', 'write_refused', 'needs_vision', 'needs_owner', 'killed', 'disabled', 'step_cap', 'deadline',
   'cost_cap', 'stalled', 'insufficient_funds', 'model_error', 'runner_error', 'company_budget'));

-- Every reservation and status read sums the tenant's calls of the last 24 hours, whatever their kind.
CREATE INDEX agent_model_calls_tenant_time ON public.agent_model_calls (tenant_id, created_at);
