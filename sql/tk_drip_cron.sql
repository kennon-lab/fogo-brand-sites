-- Tape King drip: run tk-drip every 15 minutes. NOT APPLIED. Apply only after
-- sql/tk_drip_phase3.sql is applied AND tk-drip is deployed with its secrets. Even then
-- nothing sends until program_config `drip_enabled` is true (or `drip_test_recipients`
-- lists test addresses) and `drip_sender.from` is set — the window and the other rails
-- live in public.tk_drip_due.
--
-- One-time, before applying: store the same random value that tk-drip has as its
-- TK_DRIP_SECRET Edge Function secret in Vault, e.g.
--   select vault.create_secret('<random 32+ chars>', 'tk_drip_secret');
-- (run that yourself; never commit the value).

select cron.schedule(
  'tk-drip',
  '*/15 * * * *',
  $$
  select net.http_post(
    url     := 'https://avlhnogtosjxdyibjipz.supabase.co/functions/v1/tk-drip',
    body    := '{}'::jsonb,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-tk-drip-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'tk_drip_secret')
    ),
    timeout_milliseconds := 60000
  ) as request_id;
  $$
);

-- Stop it:  select cron.unschedule('tk-drip');
