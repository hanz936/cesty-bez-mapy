import { assertEquals, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { logInfo, logError, maskEmail } from "./log.ts";

Deno.test("logInfo: JSON s level/event/ts + fields", () => {
  const orig = console.log;
  let captured = "";
  console.log = (s: string) => { captured = s; };
  try {
    logInfo("thing_happened", { order_id: "o1" });
  } finally {
    console.log = orig;
  }
  const parsed = JSON.parse(captured);
  assertEquals(parsed.level, "info");
  assertEquals(parsed.event, "thing_happened");
  assertEquals(parsed.order_id, "o1");
  assertStringIncludes(parsed.ts, "T"); // ISO timestamp
});

Deno.test("logError jde na console.error", () => {
  const orig = console.error;
  let captured = "";
  console.error = (s: string) => { captured = s; };
  try {
    logError("boom", {});
  } finally {
    console.error = orig;
  }
  assertEquals(JSON.parse(captured).level, "error");
});

Deno.test("maskEmail: vrací doménu", () => {
  assertEquals(maskEmail("Jan.Novak@Example.com"), "Example.com");
});

Deno.test("maskEmail: malformed → unknown", () => {
  assertEquals(maskEmail("neplatny"), "unknown");
});

Deno.test("an address loses its query, which can hold a token or an e-mail", () => {
  const orig = console.error;
  let captured = "";
  console.error = (s: string) => { captured = s; };
  try {
    // How Deno 2.1, the runtime of Supabase, words a failed request.
    logError("lookup_failed", {
      message: "TypeError: error sending request for url (https://db.test/rest/v1/download_tokens?select=*&token=eq.secret): client error (Connect)",
      nested: { details: "https://db.test/a?email=eq.jana%40example.com" },
    });
  } finally {
    console.error = orig;
  }
  const { message, nested } = JSON.parse(captured);
  assertEquals(message, "TypeError: error sending request for url (https://db.test/rest/v1/download_tokens client error (Connect)");
  assertEquals(nested, { details: "https://db.test/a" });
});
