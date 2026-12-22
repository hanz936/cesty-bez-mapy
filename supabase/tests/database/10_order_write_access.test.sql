BEGIN;
SELECT plan(39);

-- Objednávky, položky a souhlasy zapisuje jen server; zákazník smí jen založit vlastní novou
-- žádost o itinerář. 42501 znamená chybějící právo i zamítnutí politikou, proto aserce
-- kontrolují i text chyby.
set local client_min_messages = error; -- deploy hook hlásí chybějící vault secret (viz 05_deploy_hook)

INSERT INTO auth.users (id, email) VALUES
  ('a0000000-0000-4000-8000-000000000001', 'owner-write-test@example.com'),
  ('b0000000-0000-4000-8000-000000000002', 'other-write-test@example.com');

UPDATE public.products SET slug = slug || '-old' WHERE slug = 'itinerar-na-miru'; -- databáze se skutečným katalogem
INSERT INTO public.products (id, title, description, price, slug) VALUES
  ('10000000-0000-4000-8000-000000000001', 'Průvodce', 'Popis', 100, 'write-access-guide'),
  ('10000000-0000-4000-8000-000000000002', 'Itinerář na míru', 'Popis', 999, 'itinerar-na-miru');

INSERT INTO public.orders (id, auth_user_id, customer_email, total_amount, status)
VALUES ('20000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001',
        'owner-write-test@example.com', 100, 'completed');

INSERT INTO public.custom_itinerary_requests (id, auth_user_id, customer_name, customer_email, form_data, status)
VALUES
  ('d0000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-000000000001', 'A', 'owner-write-test@example.com', '{}', 'new'),
  ('d0000000-0000-4000-8000-00000000000b', 'b0000000-0000-4000-8000-000000000002', 'B', 'other-write-test@example.com', '{}', 'new');

-- ── Zákazník (anonymní session) ──────────────────────────────
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub": "a0000000-0000-4000-8000-000000000001", "role": "authenticated", "is_anonymous": true, "aal": "aal1"}';

SELECT throws_ok(
  $$ INSERT INTO public.orders (auth_user_id, customer_email, total_amount, status)
     VALUES ('a0000000-0000-4000-8000-000000000001', 'x@example.com', 0, 'completed') $$,
  '42501', 'permission denied for table orders', 'zákazník nevloží objednávku' );
SELECT throws_ok(
  $$ INSERT INTO public.order_items (order_id, product_id, quantity, price_at_purchase)
     VALUES ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 1, 0) $$,
  '42501', 'permission denied for table order_items', 'zákazník nepřidá položku do své objednávky' );
SELECT lives_ok(
  $$ INSERT INTO public.custom_itinerary_requests (auth_user_id, customer_name, customer_email, form_data, status)
     VALUES ('a0000000-0000-4000-8000-000000000001', 'A', 'owner-write-test@example.com', '{}', 'new') RETURNING * $$,
  'formulář založí vlastní novou žádost a dostane ji zpět' );
SELECT throws_ok(
  $$ INSERT INTO public.custom_itinerary_requests (auth_user_id, customer_name, customer_email, form_data, status)
     VALUES ('a0000000-0000-4000-8000-000000000001', 'A', 'x@example.com', '{}', 'paid') $$,
  '42501', 'new row violates row-level security policy for table "custom_itinerary_requests"',
  'žádost nejde založit ve stavu paid' );
SELECT throws_ok(
  $$ INSERT INTO public.custom_itinerary_requests (auth_user_id, customer_name, customer_email, form_data, status)
     VALUES ('b0000000-0000-4000-8000-000000000002', 'A', 'x@example.com', '{}', 'new') $$,
  '42501', 'new row violates row-level security policy for table "custom_itinerary_requests"',
  'žádost nejde založit na jiného vlastníka' );
SELECT throws_ok(
  $$ INSERT INTO public.custom_itinerary_requests (auth_user_id, customer_name, customer_email, form_data, status, final_pdf_url)
     VALUES ('a0000000-0000-4000-8000-000000000001', 'A', 'x@example.com', '{}', 'new', 'x.pdf') $$,
  '42501', 'permission denied for table custom_itinerary_requests', 'žádost nejde založit s final_pdf_url' );
SELECT throws_ok(
  $$ INSERT INTO public.custom_itinerary_requests (auth_user_id, customer_name, customer_email, form_data, status, consultation_notes)
     VALUES ('a0000000-0000-4000-8000-000000000001', 'A', 'x@example.com', '{}', 'new', 'x') $$,
  '42501', 'permission denied for table custom_itinerary_requests',
  'žádost nejde založit s jiným sloupcem (hlídá pozdější GRANT INSERT na celou tabulku)' );
SELECT throws_ok(
  $$ INSERT INTO public.newsletter_consent_log (email, consent_given, source) VALUES ('x@example.com', true, 'checkout') $$,
  '42501', 'permission denied for table newsletter_consent_log', 'zákazník nezapíše souhlas (log)' );
SELECT throws_ok(
  $$ INSERT INTO public.newsletter_consent_logs (email, consent_given, source) VALUES ('x@example.com', true, 'checkout') $$,
  '42501', 'permission denied for table newsletter_consent_logs', 'zákazník nezapíše souhlas (logs)' );
RESET ROLE;

SET LOCAL ROLE anon;
SELECT throws_ok(
  $$ INSERT INTO public.newsletter_consent_log (email, consent_given, source) VALUES ('x@example.com', true, 'checkout') $$,
  '42501', 'permission denied for table newsletter_consent_log', 'nepřihlášený nezapíše souhlas (log)' );
SELECT throws_ok(
  $$ INSERT INTO public.newsletter_consent_logs (email, consent_given, source) VALUES ('x@example.com', true, 'checkout') $$,
  '42501', 'permission denied for table newsletter_consent_logs', 'nepřihlášený nezapíše souhlas (logs)' );
RESET ROLE;

-- ── UPDATE žádosti: trvalý uživatel ne, admin ano ────────────
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub": "a0000000-0000-4000-8000-000000000001", "role": "authenticated", "is_anonymous": false, "aal": "aal2"}';
SELECT is_empty(
  $$ UPDATE public.custom_itinerary_requests SET status = 'paid', final_pdf_url = 'x.pdf'
      WHERE id = 'd0000000-0000-4000-8000-00000000000a' RETURNING id $$,
  'vlastník svou žádost nezmění' );
SET LOCAL request.jwt.claims = '{"sub": "c0000000-0000-4000-8000-000000000003", "role": "authenticated", "is_admin": true, "is_anonymous": false, "aal": "aal2"}';
SELECT results_eq(
  $$ UPDATE public.custom_itinerary_requests SET status = 'in_progress', consultation_notes = 'x'
      WHERE id = 'd0000000-0000-4000-8000-00000000000a' RETURNING status::text $$,
  $$ VALUES ('in_progress'::text) $$, 'admin žádost změní' );
RESET ROLE;
SELECT is( (SELECT final_pdf_url FROM public.custom_itinerary_requests WHERE id = 'd0000000-0000-4000-8000-00000000000a'),
           NULL, 'final_pdf_url zůstal prázdný' );
UPDATE public.custom_itinerary_requests SET status = 'new' WHERE id = 'd0000000-0000-4000-8000-00000000000a';

-- ── RPC: která žádost se propojí ─────────────────────────────
CREATE FUNCTION pg_temp.buy(payment text, slug text, request text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.create_order_with_items(jsonb_build_object(
    'stripe_payment_id', payment, 'auth_user_id', 'a0000000-0000-4000-8000-000000000001',
    'customer_email', 'owner-write-test@example.com', 'customer_name', 'A', 'total_amount', 100,
    'items', jsonb_build_array(jsonb_build_object(
      'product_id', (SELECT p.id FROM public.products p WHERE p.slug = buy.slug),
      'quantity', 1, 'price_at_purchase', 100, 'vat_rate_at_purchase', 21,
      'custom_itinerary_request_id', request))));
$$;

SET LOCAL ROLE service_role;
SELECT is( pg_temp.buy('pi_wa_guide', 'write-access-guide', 'd0000000-0000-4000-8000-00000000000a') - 'order_id',
           '{"was_created": true, "linked_request_ids": []}', 'žádost u jiného produktu se nepropojí, objednávka projde' );
SELECT is( pg_temp.buy('pi_wa_other', 'itinerar-na-miru', 'd0000000-0000-4000-8000-00000000000b') - 'order_id',
           '{"was_created": true, "linked_request_ids": []}', 'cizí žádost se nepropojí, objednávka projde' );
SELECT is( pg_temp.buy('pi_wa_invalid', 'itinerar-na-miru', 'neni-uuid') - 'order_id',
           '{"was_created": true, "linked_request_ids": []}', 'neplatné ID objednávku nezastaví' );
SELECT is( pg_temp.buy('pi_wa_missing', 'itinerar-na-miru', 'd0000000-0000-4000-8000-0000000000ff') - 'order_id',
           '{"was_created": true, "linked_request_ids": []}', 'neexistující žádost objednávku nezastaví' );
SELECT is( (SELECT count(*)::int FROM public.custom_itinerary_requests
             WHERE id IN ('d0000000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-00000000000b') AND status = 'new'),
           2, 'obě žádosti zůstaly nové' );
SELECT is_empty(
  $$ SELECT i.id FROM public.order_items i JOIN public.orders o ON o.id = i.order_id
      WHERE o.stripe_payment_id LIKE 'pi_wa_%' AND i.custom_itinerary_request_id IS NOT NULL $$,
  'odmítnutá žádost se neuloží ani k položce' );
SELECT is( pg_temp.buy('pi_wa_own', 'itinerar-na-miru', 'D0000000-0000-4000-8000-00000000000A') - 'order_id',
           '{"was_created": true, "linked_request_ids": ["d0000000-0000-4000-8000-00000000000a"]}', 'vlastní žádost se propojí' );
SELECT is( (SELECT status::text FROM public.custom_itinerary_requests WHERE id = 'd0000000-0000-4000-8000-00000000000a'),
           'paid', 'propojená žádost je zaplacená' );
UPDATE public.custom_itinerary_requests SET status = 'in_progress' WHERE id = 'd0000000-0000-4000-8000-00000000000a';
SELECT is( pg_temp.buy('pi_wa_own', 'itinerar-na-miru', 'd0000000-0000-4000-8000-00000000000a') ->> 'was_created',
           'false', 'opakované volání novou objednávku nezaloží' );
SELECT is( (SELECT status::text FROM public.custom_itinerary_requests WHERE id = 'd0000000-0000-4000-8000-00000000000a'),
           'in_progress', 'opakované volání nevrátí stav, který admin mezitím změnil' );

-- Smíšený košík: žádost zůstane u itineráře. Bez kupujícího (smazaný anonymní uživatel) se nepropojí nic.
SELECT public.create_order_with_items(jsonb_build_object(
  'stripe_payment_id', 'pi_wa_mixed', 'auth_user_id', 'a0000000-0000-4000-8000-000000000001',
  'customer_email', 'owner-write-test@example.com', 'total_amount', 1099, 'items', $$[
    {"product_id": "10000000-0000-4000-8000-000000000002", "quantity": 1, "price_at_purchase": 999, "vat_rate_at_purchase": 21, "custom_itinerary_request_id": "d0000000-0000-4000-8000-00000000000a"},
    {"product_id": "10000000-0000-4000-8000-000000000001", "quantity": 1, "price_at_purchase": 100, "vat_rate_at_purchase": 21, "custom_itinerary_request_id": null}
  ]$$::jsonb));
SELECT results_eq(
  $$ SELECT i.product_id, i.custom_itinerary_request_id FROM public.order_items i JOIN public.orders o ON o.id = i.order_id
      WHERE o.stripe_payment_id = 'pi_wa_mixed' ORDER BY i.product_id $$,
  $$ VALUES ('10000000-0000-4000-8000-000000000001'::uuid, NULL::uuid),
            ('10000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-00000000000a') $$,
  'žádost zůstane jen u položky itineráře' );
SELECT is( (SELECT status::text FROM public.custom_itinerary_requests WHERE id = 'd0000000-0000-4000-8000-00000000000a'),
           'paid', 'zaplacená je i žádost, kterou admin začal zpracovávat před platbou' );
UPDATE public.custom_itinerary_requests SET status = 'cancelled' WHERE id = 'd0000000-0000-4000-8000-00000000000a';
SELECT pg_temp.buy('pi_wa_closed', 'itinerar-na-miru', 'd0000000-0000-4000-8000-00000000000a');
SELECT is( (SELECT status::text FROM public.custom_itinerary_requests WHERE id = 'd0000000-0000-4000-8000-00000000000a'),
           'cancelled', 'uzavřenou žádost platba znovu neotevře' );
SELECT is( public.create_order_with_items($$ {"stripe_payment_id": "pi_wa_nobody", "customer_email": "x@example.com", "total_amount": 999, "items": [
    {"product_id": "10000000-0000-4000-8000-000000000002", "quantity": 1, "price_at_purchase": 999, "vat_rate_at_purchase": 21, "custom_itinerary_request_id": "d0000000-0000-4000-8000-00000000000b"}
  ]} $$) - 'order_id',
  '{"was_created": true, "linked_request_ids": []}', 'bez kupujícího se žádost nepropojí, objednávka projde' );

SELECT lives_ok(
  $$ INSERT INTO public.newsletter_consent_log (email, consent_given, source) VALUES ('x@example.com', true, 'checkout') $$,
  'server souhlas zapíše' );
RESET ROLE;

SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub": "a0000000-0000-4000-8000-000000000001", "role": "authenticated", "is_anonymous": false, "aal": "aal2"}';
SELECT is_empty(
  $$ UPDATE public.custom_itinerary_requests SET auth_user_id = 'b0000000-0000-4000-8000-000000000002'
      WHERE id = 'd0000000-0000-4000-8000-00000000000a' RETURNING id $$,
  'vlastník svou žádost nepřevede na jiného uživatele' );
SET LOCAL request.jwt.claims = '{"sub": "a0000000-0000-4000-8000-000000000001", "role": "authenticated", "is_anonymous": true, "aal": "aal1"}';
SELECT is_empty(
  $$ UPDATE public.custom_itinerary_requests SET status = 'paid', final_pdf_url = 'x.pdf'
      WHERE id = 'd0000000-0000-4000-8000-00000000000a' RETURNING id $$,
  'anonymní session svou žádost nezmění' );
RESET ROLE;

SELECT policies_are('public', 'custom_itinerary_requests',
  array['custom_itinerary_requests_owner_select', 'custom_itinerary_requests_owner_insert',
        'custom_itinerary_requests_admin_update', 'custom_itinerary_requests_admin_delete'],
  'žádosti mají přesně čtyři známé politiky');
SELECT policies_are('public', 'orders',
  array['orders_owner_select', 'orders_admin_update', 'orders_admin_delete'], 'objednávky nemají politiku pro INSERT');
SELECT policies_are('public', 'order_items',
  array['order_items_owner_select', 'order_items_admin_update', 'order_items_admin_delete'], 'položky nemají politiku pro INSERT');
SELECT policies_are('public', 'newsletter_consent_log',
  array['newsletter_consent_admin_select'], 'souhlasy (log) jen čte admin');
SELECT policies_are('public', 'newsletter_consent_logs',
  array['newsletter_consent_logs_admin_select'], 'souhlasy (logs) jen čte admin');

SELECT is( (SELECT string_agg(column_name::text, ',' ORDER BY column_name::text) FROM information_schema.column_privileges
             WHERE table_schema = 'public' AND table_name = 'custom_itinerary_requests'
               AND grantee = 'authenticated' AND privilege_type = 'INSERT'),
           'auth_user_id,customer_email,customer_name,form_data,status', 'zákazník vyplní jen pět sloupců žádosti' );
SELECT is_empty(
  $$ SELECT grantee, table_name FROM information_schema.role_table_grants
      WHERE table_schema = 'public' AND privilege_type = 'INSERT' AND grantee IN ('anon', 'authenticated', 'PUBLIC')
        AND table_name IN ('orders', 'order_items', 'newsletter_consent_log', 'newsletter_consent_logs', 'custom_itinerary_requests') $$,
  'žádná role webu nemá INSERT na celou tabulku' );
SELECT ok( not has_function_privilege('anon', 'public.create_order_with_items(jsonb)', 'execute')
       and not has_function_privilege('authenticated', 'public.create_order_with_items(jsonb)', 'execute'),
           'objednávku přes RPC založí jen server' );

SELECT * FROM finish();
ROLLBACK;
