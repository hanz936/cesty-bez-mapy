-- Orders, order items and consent records are written only by the server; a customer may only
-- submit a new custom itinerary request.
--
-- 1) orders, order_items, newsletter_consent_log(s): no INSERT for anon/authenticated. The
--    checkout webhook and the edge functions write as service_role, the admin has no create form.
-- 2) custom_itinerary_requests: INSERT only as the caller's own request in status 'new' without a
--    final PDF, and only the five columns the web form sends; UPDATE only for the admin.
-- 3) create_order_with_items: links and marks an itinerary request only when it belongs to the
--    buyer and the item is the custom itinerary product; returns linked_request_ids.
--
-- A column-level INSERT grant is cancelled by any later table-level GRANT INSERT; guarded by
-- supabase/tests/database/10_order_write_access.test.sql.
--
-- Re-runnable (drop policy if exists; grants, revokes and create or replace are idempotent).
-- Locks: every policy statement takes AccessExclusiveLock on its table and on the tables in
-- supautils.policy_grants, hence lock_timeout as the first and last statement (house pattern,
-- see 20261010135203_admin_dashboard_access.sql).

set lock_timeout = '5s';

drop policy if exists "orders_owner_insert" on "public"."orders";
drop policy if exists "order_items_owner_insert" on "public"."order_items";
drop policy if exists "newsletter_consent_public_insert" on "public"."newsletter_consent_log";
drop policy if exists "newsletter_consent_logs_public_insert" on "public"."newsletter_consent_logs";

revoke insert on "public"."orders", "public"."order_items", "public"."newsletter_consent_log",
  "public"."newsletter_consent_logs" from "anon", "authenticated";

drop policy if exists "custom_itinerary_requests_owner_insert" on "public"."custom_itinerary_requests";
create policy "custom_itinerary_requests_owner_insert" on "public"."custom_itinerary_requests"
  for insert to "authenticated"
  with check (
    "auth_user_id" = (select "auth"."uid"())
    and "status" = 'new'
    and "final_pdf_url" is null
  );

comment on policy "custom_itinerary_requests_owner_insert" on "public"."custom_itinerary_requests" is
  'Customers submit their own new request; status and the final PDF are set by the server and the admin.';

revoke insert on "public"."custom_itinerary_requests" from "anon", "authenticated";
grant insert ("auth_user_id", "customer_name", "customer_email", "form_data", "status")
  on "public"."custom_itinerary_requests" to "authenticated";

drop policy if exists "custom_itinerary_requests_owner_update" on "public"."custom_itinerary_requests";
drop policy if exists "custom_itinerary_requests_admin_update" on "public"."custom_itinerary_requests";
create policy "custom_itinerary_requests_admin_update" on "public"."custom_itinerary_requests"
  for update to "authenticated"
  using ((select "public"."is_admin"()))
  with check ((select "public"."is_admin"()));

comment on policy "custom_itinerary_requests_admin_update" on "public"."custom_itinerary_requests" is
  'Among web users only admins change a request; the server writes as service_role.';

create or replace function public.create_order_with_items(p_payload jsonb) returns jsonb
    language plpgsql
    set search_path to ''
    as $$
declare
  v_order_id uuid;
  v_was_created boolean;
  v_customer_id uuid;
  v_total_amount numeric;
  v_download_token text;
  v_download_expires_at timestamptz;
  v_linked_request_ids uuid[];
  v_item jsonb;
  v_auth_user_id uuid := nullif(p_payload->>'auth_user_id', '')::uuid;
  v_request_id uuid;
begin
  v_customer_id := nullif(p_payload->>'customer_id', '')::uuid;
  v_total_amount := (p_payload->>'total_amount')::numeric;
  v_download_token := nullif(p_payload->>'download_token', '');
  v_download_expires_at := nullif(p_payload->>'download_expires_at', '')::timestamptz;

  insert into public.orders (
    auth_user_id, customer_id, customer_email, customer_name, total_amount,
    stripe_payment_id, status, is_company, company_name, company_ico,
    company_dic, billing_street, billing_city, billing_zip
  ) values (
    v_auth_user_id,
    v_customer_id,
    p_payload->>'customer_email',
    p_payload->>'customer_name',
    v_total_amount,
    p_payload->>'stripe_payment_id',
    'completed',
    coalesce((p_payload->>'is_company')::boolean, false),
    nullif(p_payload->>'company_name', ''),
    nullif(p_payload->>'company_ico', ''),
    nullif(p_payload->>'company_dic', ''),
    nullif(p_payload->>'billing_street', ''),
    nullif(p_payload->>'billing_city', ''),
    nullif(p_payload->>'billing_zip', '')
  )
  on conflict (stripe_payment_id) do nothing
  returning id into v_order_id;

  if v_order_id is not null then
    v_was_created := true;
  else
    v_was_created := false;
    select id into v_order_id
      from public.orders
      where stripe_payment_id = p_payload->>'stripe_payment_id';
  end if;

  v_linked_request_ids := array[]::uuid[];
  for v_item in select * from jsonb_array_elements(p_payload->'items')
  loop
    -- Žádost se propojí, jen když patří kupujícímu a položka je itinerář na míru. Cokoli
    -- jiného (i neplatné ID, proto porovnání jako text) se ignoruje: zaplacená objednávka
    -- musí projít.
    select r.id into v_request_id
      from public.custom_itinerary_requests r
      join public.products p on p.id = (v_item->>'product_id')::uuid
     where r.id::text = lower(v_item->>'custom_itinerary_request_id')
       and r.auth_user_id = v_auth_user_id
       and p.slug = 'itinerar-na-miru';

    insert into public.order_items (
      order_id, product_id, quantity, price_at_purchase,
      vat_rate_at_purchase, custom_itinerary_request_id
    ) values (
      v_order_id,
      (v_item->>'product_id')::uuid,
      (v_item->>'quantity')::int,
      (v_item->>'price_at_purchase')::numeric,
      (v_item->>'vat_rate_at_purchase')::numeric,
      v_request_id
    )
    on conflict (order_id, product_id) do nothing;

    if v_request_id is not null then
      v_linked_request_ids := v_linked_request_ids || v_request_id;
    end if;
  end loop;

  -- Jen s novou objednávkou: opakovaná událost nesmí vrátit stav, který admin mezitím změnil.
  if v_was_created then
    update public.custom_itinerary_requests
       set status = 'paid', updated_at = now()
     where id = any(v_linked_request_ids)
       and status in ('new', 'in_progress');
  end if;

  if v_download_token is not null then
    insert into public.download_tokens (order_id, token, expires_at)
    select v_order_id, v_download_token, v_download_expires_at
    where not exists (
      select 1 from public.download_tokens where order_id = v_order_id
    );
  end if;

  if v_was_created and v_customer_id is not null then
    update public.customers
       set total_spent = coalesce(total_spent, 0) + v_total_amount,
           last_purchase_at = now()
     where id = v_customer_id;
  end if;

  return jsonb_build_object(
    'order_id', v_order_id,
    'was_created', v_was_created,
    'linked_request_ids', to_jsonb(v_linked_request_ids)
  );
end;
$$;

comment on function public.create_order_with_items(jsonb) is
  'Creates an order with its items atomically; idempotent by stripe_payment_id. Links an itinerary request only when it belongs to the buyer and the item is the custom itinerary product; returns order_id, was_created and linked_request_ids.';

reset lock_timeout;
