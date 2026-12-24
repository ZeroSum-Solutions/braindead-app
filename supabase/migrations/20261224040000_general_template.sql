-- industry-templates.md IT-3, IT-12: setup also stores the `general` template. The check held four ids.
-- The new check accepts every stored row, and it changes no row, grant, policy or index.
ALTER TABLE public.tenant_setups
  DROP CONSTRAINT tenant_setups_template_id,
  ADD CONSTRAINT tenant_setups_template_id CHECK (template_id IN ('jewelry', 'crafts', 'agency', 'fitness', 'general'));
