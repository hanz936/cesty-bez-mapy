BEGIN;
SELECT plan(6);

-- Úklid IP adres z rate_limit_counters. Test spouští přímo příkaz uložený v cron.job,
-- takže hlídá to, co v noci opravdu poběží, ne jeho opis.
SELECT is( (SELECT count(*)::int FROM cron.job
             WHERE jobname = 'purge-rate-limit-counters' AND schedule = '0 4 * * *' AND active),
           1, 'úklid běží jako jediná aktivní úloha jednou denně' );

INSERT INTO public.rate_limit_counters (bucket, window_start, request_count) VALUES
  ('test:po-dobe',   now() - interval '24 hours 1 second', 1),
  ('test:na-hranici', now() - interval '24 hours',          1),
  -- Nejdelší okno v edge funkcích je 3600 s (submit-review, get-review-request).
  ('test:v-okne',    now() - interval '59 minutes',        10);

SELECT lives_ok( (SELECT command FROM cron.job WHERE jobname = 'purge-rate-limit-counters'),
                 'příkaz úlohy proběhne bez chyby' );

SELECT is( (SELECT count(*)::int FROM public.rate_limit_counters WHERE bucket = 'test:po-dobe'),
           0, 'řádek starší než 24 hodin zmizí' );
SELECT is( (SELECT count(*)::int FROM public.rate_limit_counters WHERE bucket = 'test:na-hranici'),
           1, 'řádek starý přesně 24 hodin zůstane' );
SELECT is( (SELECT request_count FROM public.rate_limit_counters WHERE bucket = 'test:v-okne'),
           10, 'počítadlo běžícího okna úklid nezmění' );
SELECT ok( NOT public.check_rate_limit('test:v-okne', 10, 3600),
           'vyčerpaný hodinový limit platí i po úklidu' );

SELECT * FROM finish();
ROLLBACK;
