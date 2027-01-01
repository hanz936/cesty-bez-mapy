-- Purge visitor IP addresses kept in rate_limit_counters.bucket.
-- The longest window passed to check_rate_limit is 3600 s, so a row older than 24 hours
-- no longer limits anything. The job runs daily, so a row lives at most 48 hours.

select cron.schedule(
  'purge-rate-limit-counters',
  '0 4 * * *',
  $$delete from public.rate_limit_counters where window_start < now() - interval '24 hours'$$
);
