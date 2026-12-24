-- BT-9: an event names the step it settles and the attempt that recorded it. The rows alone could not say whether a
-- late or repeated bill belongs to a step, or whether that step already has its bill. Events from before this
-- migration have neither, so no report matches them.
ALTER TABLE public.browser_run_events
  ADD COLUMN step bigint,
  ADD COLUMN attempt integer CONSTRAINT browser_run_events_attempt CHECK (attempt >= 0);
