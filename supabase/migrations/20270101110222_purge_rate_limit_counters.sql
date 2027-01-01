-- Purge visitor IP addresses kept in rate_limit_counters.bucket.
-- The longest window passed to check_rate_limit is 3600 s, so a row older than 24 hours
-- no longer limits anything. Age counts from the start of the visitor's last window.
-- Hourly, because pg_cron never catches up on a missed run: the IP is normally gone within
-- 25 hours, and a 2-day limit stated in the privacy policy survives an outage.

select cron.schedule(
  'purge-rate-limit-counters',
  '0 * * * *',
  $$delete from public.rate_limit_counters where window_start < now() - interval '24 hours'$$
);
