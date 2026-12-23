// The real functions behind their real wrapper (CORS, Sentry, key check); only fetch is replaced.
// A damaged request is the sender's mistake, so it must not end as a 5xx, which Sentry reports.
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

const contact = { form_type: "contact", name: "Jana", email: "jana@example.com", message: "Dobrý den, mám dotaz.", captchaToken: "t" };
const checkout = {
  line_items: [{ product_id: "11111111-1111-4111-8111-111111111111" }],
  success_url: "http://localhost:5173/ok",
  cancel_url: "http://localhost:5173/kosik",
};

/** Public function → the error for a value of a wrong type, and objects that hold one. */
const WRONG_TYPES: Record<string, [string, unknown[]][]> = {
  "create-checkout-session": [
    ["Chybí položky k objednání (line_items)", [{ ...checkout, line_items: [null] }, { ...checkout, line_items: [{ product_id: "x" }] }]],
    ["Nepovolená URL adresa", [{ ...checkout, success_url: 5 }, { ...checkout, cancel_url: 5 }]],
  ],
  "get-blog-preview": [["Missing slug", [{ slug: 5, token: "t" }]], ["Invalid token", [{ slug: "s", token: 5 }]]],
  "get-download-url": [["Chybí download token", [{ token: 5 }]]],
  "get-order-by-session": [["Chybí session_id", [{ session_id: 5 }]]],
  "get-review-request": [["invalid_token", [{ token: 5 }]]],
  "submit-contact-form": [
    ["invalid_name", [{ ...contact, name: 5 }]],
    ["invalid_email", [{ ...contact, email: 5 }]],
    ["invalid_message", [{ ...contact, message: 5 }]],
  ],
  "submit-review": [["invalid_token", [{ token: 5 }]]],
  "subscribe-newsletter": [["invalid_email", [{ email: 5, captchaToken: "t" }]]],
};

for (const [name, value] of Object.entries({
  SUPABASE_URL: "http://supabase.test",
  SUPABASE_PUBLISHABLE_KEYS: '{"default":"sb_publishable_test"}',
  SUPABASE_SECRET_KEYS: '{"default":"sb_secret_test"}',
  STRIPE_SECRET_KEY: "sk_test_fake",
})) Deno.env.set(name, value);
Deno.env.delete("SENTRY_DSN");
// Stripe wants an object: on anything else its library throws outside the test.
globalThis.fetch = (input) =>
  Promise.resolve(Response.json(new Request(input).url.startsWith("https://api.stripe.com/") ? {} : true));

type Fetch = (req: Request) => Promise<Response>;
const handlers: Record<string, Fetch> = {};
const serve = Object.getOwnPropertyDescriptor(Deno, "serve")!;
try {
  for (const name of Object.keys(WRONG_TYPES)) {
    Object.defineProperty(Deno, "serve", { configurable: true, value: (handler: Fetch) => (handlers[name] = handler) });
    await import(`../${name}/index.ts`);
  }
} finally {
  Object.defineProperty(Deno, "serve", serve);
}

for (const [name, wrongTypes] of Object.entries(WRONG_TYPES)) {
  const answer = async (body: string) => {
    const res = await handlers[name](
      new Request(`http://localhost/${name}`, { method: "POST", headers: { apikey: "sb_publishable_test" }, body }),
    );
    return { status: res.status, error: (await res.json()).error };
  };

  Deno.test(`${name}: a damaged body gets 400`, async () => {
    for (const body of ["", "not json", "null", "5", "[]", "{}"]) assertEquals((await answer(body)).status, 400, body);
    for (const [error, values] of wrongTypes) {
      for (const body of values.map((value) => JSON.stringify(value))) assertEquals(await answer(body), { status: 400, error }, body);
    }
  });
}

// The functions for the admin panel need a signed-in user, so this reads the source.
Deno.test("functions read JSON through readJsonObject", async () => {
  const functions = new URL("../", import.meta.url);
  const own: string[] = [];
  for await (const { name, isDirectory } of Deno.readDir(functions)) {
    if (!isDirectory || name.startsWith("_")) continue;
    if (/\breq(uest)?\.json\(/.test(await Deno.readTextFile(new URL(`${name}/index.ts`, functions)))) own.push(name);
  }
  // These three catch broken JSON themselves; only submit-review also refuses null.
  assertEquals(own.sort(), ["create-invoice", "ecomail-sync", "submit-review"]);
});
