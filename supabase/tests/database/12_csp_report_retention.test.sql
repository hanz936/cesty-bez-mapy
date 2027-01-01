BEGIN;
SELECT plan(4);

-- Úklid CSP hlášení, která nesou IP adresu a prohlížeč návštěvníka. Spouští se přímo
-- příkaz uložený v cron.job.
SELECT is( (SELECT count(*)::int FROM cron.job
             WHERE jobname = 'purge-csp-reports' AND schedule = '0 4 * * *' AND active),
           1, 'úklid CSP hlášení běží jako jediná aktivní úloha jednou denně' );

INSERT INTO public.csp_reports (disposition, raw, client_ip, created_at) VALUES
  ('report', '{"test": "po-dobe"}',    '192.0.2.1', now() - interval '30 days 1 second'),
  ('report', '{"test": "na-hranici"}', '192.0.2.2', now() - interval '30 days');

SELECT lives_ok( (SELECT command FROM cron.job WHERE jobname = 'purge-csp-reports'),
                 'příkaz úlohy proběhne bez chyby' );

SELECT is( (SELECT count(*)::int FROM public.csp_reports WHERE client_ip = '192.0.2.1'),
           0, 'hlášení starší než 30 dní zmizí' );
SELECT is( (SELECT count(*)::int FROM public.csp_reports WHERE client_ip = '192.0.2.2'),
           1, 'hlášení staré přesně 30 dní zůstane' );

SELECT * FROM finish();
ROLLBACK;
