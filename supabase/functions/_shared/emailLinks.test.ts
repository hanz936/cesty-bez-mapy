import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { ROUTES } from "../../../src/constants/routes.ts";
import { buildDownloadUrl, buildReviewUrl } from "./emailLinks.ts";

Deno.test("links in e-mails open pages the web really has", () => {
  const before = Deno.env.get("SITE_URL");
  try {
    for (const [siteUrl, origin] of [
      ["https://www.example.cz", "https://www.example.cz"],
      ["https://www.example.cz/", "https://www.example.cz"],
      ["", "https://cestybezmapy.cz"],
    ]) {
      Deno.env.set("SITE_URL", siteUrl);
      assertEquals(buildDownloadUrl("abc123"), `${origin}${ROUTES.DOWNLOAD}?token=abc123`);
      assertEquals(buildReviewUrl("abc123"), `${origin}${ROUTES.REVIEW_SUBMIT}?token=abc123`);
    }
  } finally {
    if (before === undefined) Deno.env.delete("SITE_URL");
    else Deno.env.set("SITE_URL", before);
  }
});

// stripe-webhook cannot be imported without its secrets, so this reads the source.
Deno.test("no function builds these links on its own", async () => {
  const functions = new URL("../", import.meta.url);
  const callers: Record<string, string[]> = { buildDownloadUrl: [], buildReviewUrl: [] };
  for await (const { name, isDirectory } of Deno.readDir(functions)) {
    if (!isDirectory || name.startsWith("_")) continue;
    for await (const { name: file } of Deno.readDir(new URL(`${name}/`, functions))) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
      const source = await Deno.readTextFile(new URL(`${name}/${file}`, functions));
      // Not followed by a dot: Fakturoid's own /download.pdf is fine.
      assertEquals(source.match(/\/(download|stahnout|recenze)\b(?!\.)/g), null, `${name}/${file} builds a link itself`);
      for (const helper in callers) if (source.includes(`${helper}(`)) callers[helper].push(name);
    }
  }
  assertEquals(callers.buildDownloadUrl.sort(), ["resend-email", "send-custom-itinerary-email", "stripe-webhook"]);
  assertEquals(callers.buildReviewUrl, ["stripe-webhook"]);
});
