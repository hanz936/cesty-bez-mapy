import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { parse } from "https://deno.land/std@0.224.0/toml/mod.ts";

// verify_jwt (on by default) is meant for functions that only a signed-in user calls.
// @supabase/server requires it off for every other auth mode.
Deno.test("functions that do not require a signed-in user have verify_jwt turned off", async () => {
  const functions = new URL("../", import.meta.url);
  const config = parse(await Deno.readTextFile(new URL("../config.toml", functions))) as {
    functions: Record<string, { verify_jwt?: boolean }>;
  };
  const missing: string[] = [];
  for await (const { name, isDirectory } of Deno.readDir(functions)) {
    if (!isDirectory || name.startsWith("_")) continue;
    const source = await Deno.readTextFile(new URL(`${name}/index.ts`, functions));
    const auth = source.match(/serveEdge\(\{ auth: (\[[^\]]*\]|"[a-z]+")/)?.[1];
    assert(auth, `${name}: auth mode not found`);
    if (auth !== '"user"' && config.functions[name]?.verify_jwt !== false) missing.push(name);
  }
  assertEquals(missing, []);
});
