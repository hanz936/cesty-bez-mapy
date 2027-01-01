-- Purge pg_cron run history, which the extension never cleans up itself
-- (job and retention as recommended by the Supabase and pg_cron docs).

select cron.schedule(
  'purge-cron-run-history',
  '30 4 * * *',
  $$delete from cron.job_run_details where end_time < now() - interval '7 days'$$
);
