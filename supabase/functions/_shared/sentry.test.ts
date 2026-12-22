import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { reportProblem, withSentry } from "./sentry.ts";

Deno.test("withSentry passes through a normal response when Sentry disabled", async () => {
  Deno.env.delete("SENTRY_DSN");
  const handler = withSentry(
    () => new Response("ok", { status: 200 }),
    "test-fn",
  );
  const res = await handler(new Request("http://localhost/"));
  assertEquals(res.status, 200);
  assertEquals(await res.text(), "ok");
});

Deno.test("withSentry re-throws handler errors when Sentry disabled", async () => {
  Deno.env.delete("SENTRY_DSN");
  const handler = withSentry(() => {
    throw new Error("boom");
  }, "test-fn");
  await assertRejects(() => handler(new Request("http://localhost/")), Error, "boom");
});

Deno.test("reportProblem is a no-op when Sentry is disabled", async () => {
  Deno.env.delete("SENTRY_DSN");
  await reportProblem("problem", { fn: "test-fn" });
});

// From here on the SDK stays initialised for the rest of this file.
Deno.test("reportProblem sends each event with its own tags only", async () => {
  const originalFetch = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = async (input, init) => {
    sent.push(await new Request(input, init).text());
    return new Response("{}");
  };
  Deno.env.set("SENTRY_DSN", "https://key@o1.ingest.sentry.io/1");
  try {
    await reportProblem("first", { fn: "test-fn", stripe_event_id: "evt_1" });
    await reportProblem("second", { fn: "test-fn" });
  } finally {
    globalThis.fetch = originalFetch;
    Deno.env.delete("SENTRY_DSN");
  }
  assertEquals(sent.length, 2);
  assertEquals(sent[0].includes('"stripe_event_id":"evt_1"'), true);
  assertEquals(sent[0].includes('"fingerprint":["first","test-fn","evt_1"]'), true);
  assertEquals(sent[1].includes("second"), true);
  assertEquals(sent[1].includes("evt_1"), false);
});

Deno.test("reportProblem does not throw when Sentry is unreachable", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.reject(new TypeError("network"));
  Deno.env.set("SENTRY_DSN", "https://key@o1.ingest.sentry.io/1");
  try {
    await reportProblem("problem", { fn: "test-fn" });
  } finally {
    globalThis.fetch = originalFetch;
    Deno.env.delete("SENTRY_DSN");
  }
});
