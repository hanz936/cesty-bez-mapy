BEGIN;
SELECT plan(4);

-- Úklid historie běhů pg_cron, kterou samo rozšíření nikdy nemaže.
SELECT is( (SELECT count(*)::int FROM cron.job
             WHERE jobname = 'purge-cron-run-history' AND schedule = '30 4 * * *' AND active),
           1, 'úklid historie běží jako jediná aktivní úloha jednou denně' );

INSERT INTO cron.job_run_details (jobid, runid, username, status, start_time, end_time) VALUES
  (0, -1, current_user, 'succeeded', now() - interval '8 days', now() - interval '7 days 1 second'),
  (0, -2, current_user, 'succeeded', now() - interval '8 days', now() - interval '7 days');

SELECT lives_ok( (SELECT command FROM cron.job WHERE jobname = 'purge-cron-run-history'),
                 'příkaz úlohy proběhne bez chyby' );

SELECT is( (SELECT count(*)::int FROM cron.job_run_details WHERE runid = -1),
           0, 'běh starší než 7 dní zmizí' );
SELECT is( (SELECT count(*)::int FROM cron.job_run_details WHERE runid = -2),
           1, 'běh starý přesně 7 dní zůstane' );

SELECT * FROM finish();
ROLLBACK;
