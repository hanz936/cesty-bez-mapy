-- Purge CSP reports, which carry the visitor's IP address and user agent.
-- The admin only counts reports from the last 7 days.

select cron.schedule(
  'purge-csp-reports',
  '0 4 * * *',
  $$delete from public.csp_reports where created_at < now() - interval '30 days'$$
);
