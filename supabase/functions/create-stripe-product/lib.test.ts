import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { buildStripeImageUrls, syncProduct } from "./lib.ts";

const ROW = {
  id: "p1",
  title: "Island",
  description: "Popis",
  price: 700,
  image_url: null as string | null,
  gallery_images: null as unknown,
  stripe_product_id: "prod_1" as string | null,
  stripe_price_id: "price_1" as string | null,
  stripe_sync_error: "stará chyba" as string | null,
};
const PRICE = { id: "price_1", active: true, currency: "czk", product: "prod_1", unit_amount: 70000 };

/** Two products rows and a Stripe account that remember what the sync did to them. */
function setup(row: Partial<typeof ROW> = {}, price: Partial<typeof PRICE> = {}) {
  const world = {
    row: { ...ROW, ...row },
    /** Same data under another ID: no sync of `row` may touch it. */
    other: { ...ROW, ...row, id: "other" },
    prices: [{ ...PRICE, ...price }],
    /** Every write in order: "products.update", "db.update", … with its parameters. */
    // deno-lint-ignore no-explicit-any
    calls: [] as Array<[string, any]>,
    /** Makes the named call fail. */
    fail: {} as Record<string, unknown>,
    /** Runs right before the IDs are written; the argument says which write it is, from 1. */
    beforeWrite: (_attempt: number) => {},
  };
  // deno-lint-ignore no-explicit-any
  const call = (name: string, params: any, result: () => unknown) => {
    if (name !== "prices.retrieve") world.calls.push([name, params]);
    return name in world.fail ? Promise.reject(world.fail[name]) : Promise.resolve(result());
  };
  /** prod_new, prod_new2, … */
  const newId = (id: string, name: string) => {
    const count = world.calls.filter(([called]) => called === name).length;
    return count > 1 ? id + count : id;
  };
  let attempts = 0;
  const stripe = {
    products: {
      create: (params: unknown) => call("products.create", params, () => ({ id: newId("prod_new", "products.create") })),
      update: (id: string, params: object) => call("products.update", { id, ...params }, () => ({ id })),
    },
    prices: {
      retrieve: (id: string) => call("prices.retrieve", id, () => {
        const found = world.prices.find((p) => p.id === id);
        if (!found) throw Object.assign(new Error("No such price"), { code: "resource_missing" });
        return found;
      }),
      create: (params: Partial<typeof PRICE>) => call("prices.create", params, () => {
        const id = newId("price_new", "prices.create");
        world.prices.push({ ...PRICE, ...params, id });
        return { id };
      }),
    },
  };
  const db = {
    from: () => ({
      select: () => ({
        eq: (_: string, id: string) => ({
          maybeSingle: () =>
            Promise.resolve({
              data: id === world.row.id ? { ...world.row } : null,
              error: world.fail["db.select"] ?? null,
            }),
        }),
      }),
      update: (values: object) => {
        const filters: Array<[string, string, unknown]> = [];
        const query = {
          eq: (column: string, value: unknown) => query.filter(column, "eq", value),
          filter: (column: string, operator: string, value: unknown) => {
            filters.push([column, operator, value]);
            return query;
          },
          select: () => {
            world.beforeWrite(++attempts);
            const error = world.fail["db.update"] ?? null;
            // As in SQL: null never equals anything, it only matches "is".
            const matching = [world.row, world.other].filter((row) =>
              filters.every(([column, operator, value]) =>
                (operator === "is") === (value === null) && row[column as keyof typeof ROW] === value
              )
            );
            if (error || matching.length === 0) return Promise.resolve({ data: error ? null : [], error });
            world.calls.push(["db.update", values]);
            return Promise.resolve({ data: matching.map((row) => ({ ...Object.assign(row, values) })), error: null });
          },
        };
        return query;
      },
    }),
  };
  const sync = (force_recreate?: boolean, product_id: string | undefined = "p1") =>
    // deno-lint-ignore no-explicit-any
    syncProduct(db as any, stripe as any, { product_id, force_recreate });
  const names = () => world.calls.map(([name]) => name);
  return { world, sync, names };
}

Deno.test("a changed name, description and images update the product and keep the price", async () => {
  const { world, sync } = setup({ title: "Island v zimě", image_url: "https://x/a.jpg" });

  const response = await sync();

  assertEquals(world.calls, [
    ["products.update", {
      id: "prod_1",
      name: "Island v zimě",
      description: "Popis",
      images: ["https://x/a.jpg"],
      active: true,
    }],
    ["db.update", { stripe_product_id: "prod_1", stripe_price_id: "price_1", stripe_sync_error: null }],
  ]);
  assertEquals(response.status, 200);
  assertEquals(await response.json(), { success: true, stripe_product_id: "prod_1", stripe_price_id: "price_1" });
});

Deno.test("removed images and description are cleared in Stripe with empty strings", async () => {
  const { world, sync } = setup({ description: "", gallery_images: [] });
  await sync();
  assertEquals([world.calls[0][1].description, world.calls[0][1].images], ["", ""]);
});

Deno.test("a changed price creates exactly one new price, and the next sync reuses it", async () => {
  const { world, sync, names } = setup({ price: 300.03 });
  await sync();
  assertEquals(names(), ["products.update", "prices.create", "db.update"]);
  assertEquals(world.calls[1][1], {
    product: "prod_1",
    unit_amount: 30003,
    currency: "czk",
    metadata: { supabase_product_id: "p1" },
  });
  assertEquals(world.row.stripe_price_id, "price_new");

  await sync();
  assertEquals(names().slice(3), ["products.update", "db.update"]);
  assertEquals(world.row.stripe_price_id, "price_new");
});

for (
  const [reason, price] of [
    ["is archived", { active: false }],
    ["has another currency", { currency: "eur" }],
    ["belongs to another product", { product: "prod_2" }],
    ["is unknown to Stripe", { id: "price_other" }],
  ] as Array<[string, Partial<typeof PRICE>]>
) {
  Deno.test(`a stored price that ${reason} is replaced`, async () => {
    const { world, sync } = setup({}, price);
    await sync();
    assertEquals(world.row.stripe_price_id, "price_new");
  });
}

Deno.test("another Stripe error while reading the price fails the sync and writes nothing", async () => {
  const { world, sync, names } = setup();
  world.fail["prices.retrieve"] = new Error("Stripe is down");
  await assertRejects(() => sync(), Error, "Stripe is down");
  assertEquals(names(), ["products.update"]);
});

Deno.test("a stored product that Stripe does not know fails the sync and keeps the IDs", async () => {
  const { world, sync, names } = setup({ price: 800 });
  world.fail["products.update"] = new Error("No such product");
  await assertRejects(() => sync(), Error, "No such product");
  assertEquals(names(), ["products.update"]);
  assertEquals([world.row.stripe_product_id, world.row.stripe_price_id], ["prod_1", "price_1"]);
});

Deno.test("a product without Stripe IDs gets a product and a price", async () => {
  const { world, sync, names } = setup({ description: "", stripe_product_id: null, stripe_price_id: null });
  await sync();
  assertEquals(names(), ["products.create", "prices.create", "db.update"]);
  assertEquals(world.calls[0][1], {
    name: "Island",
    description: undefined,
    images: [],
    metadata: { supabase_product_id: "p1" },
  });
  assertEquals(world.row, {
    ...ROW,
    description: "",
    stripe_product_id: "prod_new",
    stripe_price_id: "price_new",
    stripe_sync_error: null,
  });
  assertEquals(world.other.stripe_product_id, null);
});

Deno.test("re-sync archives the old product only after the new IDs are stored", async () => {
  const { world, sync, names } = setup();
  await sync(true);
  assertEquals(names(), ["products.create", "prices.create", "db.update", "products.update"]);
  assertEquals(world.calls[3][1], { id: "prod_1", active: false });
  assertEquals([world.row.stripe_product_id, world.row.stripe_price_id], ["prod_new", "price_new"]);
});

for (
  const [step, error] of [
    ["prices.create", new Error("Stripe is down")],
    // supabase-js returns a plain object, not an Error.
    ["db.update", { message: "db is down" }],
  ] as const
) {
  Deno.test(`re-sync that fails at ${step} keeps the old product on sale`, async () => {
    const { world, sync, names } = setup();
    world.fail[step] = error;
    await assertRejects(() => sync(true), Error, error.message);
    assertEquals(names().includes("products.update"), false);
    assertEquals(world.row.stripe_product_id, "prod_1");
  });
}

Deno.test("re-sync succeeds when the old product cannot be archived", async () => {
  const { world, sync } = setup();
  world.fail["products.update"] = new Error("No such product");
  assertEquals((await sync(true)).status, 200);
  assertEquals(world.row.stripe_product_id, "prod_new");
});

Deno.test("a price saved during the sync wins and is synced", async () => {
  const { world, sync } = setup({ price: 800 });
  world.beforeWrite = (attempt) => attempt === 1 && Object.assign(world.row, { price: 900 });
  const response = await sync();
  assertEquals(world.row.stripe_price_id, "price_new2");
  assertEquals(world.prices.find((price) => price.id === "price_new2")?.unit_amount, 90000);
  assertEquals((await response.json()).stripe_price_id, "price_new2");
});

Deno.test("a sync overtaken by a re-sync updates the new product and does not bring the old one back", async () => {
  const { world, sync } = setup({ title: "Island v zimě" });
  world.prices.push({ ...PRICE, id: "price_2", product: "prod_2" });
  world.beforeWrite = (attempt) =>
    attempt === 1 && Object.assign(world.row, { stripe_product_id: "prod_2", stripe_price_id: "price_2" });
  await sync();
  assertEquals([world.row.stripe_product_id, world.row.stripe_price_id], ["prod_2", "price_2"]);
  assertEquals([world.calls[1][1].id, world.calls[1][1].name], ["prod_2", "Island v zimě"]);
});

Deno.test("a re-sync overtaken by a new price archives the old product only after its own IDs are stored", async () => {
  const { world, sync, names } = setup();
  world.beforeWrite = (attempt) => attempt === 1 && Object.assign(world.row, { price: 900 });
  await sync(true);
  assertEquals(names().slice(-2), ["db.update", "products.update"]);
  assertEquals(world.calls.at(-1)?.[1], { id: "prod_1", active: false });
  assertEquals([world.row.stripe_product_id, world.row.stripe_price_id], ["prod_new2", "price_new2"]);
});

Deno.test("a product that keeps changing fails the sync after the second try", async () => {
  const { world, sync, names } = setup();
  world.beforeWrite = (attempt) => Object.assign(world.row, { price: 900 + attempt });
  await assertRejects(() => sync(), Error, "changed again");
  assertEquals(names().includes("db.update"), false);
});

Deno.test("details saved during the sync reach Stripe last, with one repeat at most", async () => {
  for (const [column, field] of [["title", "name"], ["description", "description"]]) {
    const { world, sync, names } = setup();
    world.beforeWrite = (attempt) => Object.assign(world.row, { [column]: `Text ${attempt}` });
    assertEquals((await sync()).status, 200);
    assertEquals(names(), ["products.update", "db.update", "products.update", "db.update"]);
    assertEquals(world.calls[2][1][field], "Text 1");
  }
});

Deno.test("details saved during a re-sync go to the new product, not to a third one", async () => {
  const { world, sync, names } = setup();
  world.beforeWrite = (attempt) =>
    attempt === 1 && Object.assign(world.row, { gallery_images: [{ src: "https://x/g.jpg" }] });
  await sync(true);
  assertEquals(names(), [
    "products.create",
    "prices.create",
    "db.update",
    "products.update",
    "products.update",
    "db.update",
  ]);
  assertEquals([world.calls[4][1].id, world.calls[4][1].images], ["prod_new", ["https://x/g.jpg"]]);
});

Deno.test("bad requests do not reach Stripe", async () => {
  const { world, sync } = setup();
  assertEquals((await sync(false, "")).status, 400);
  assertEquals((await sync(false, "p2")).status, 404);
  for (const price of [0, 100000.01]) {
    world.row.price = price;
    assertEquals((await sync()).status, 400);
  }
  assertEquals(world.calls, []);

  world.row.price = 100000;
  assertEquals((await sync()).status, 200);
});

Deno.test("a database read error fails the sync before Stripe is called", async () => {
  const { world, sync } = setup();
  world.fail["db.select"] = { message: "db is down" };
  await assertRejects(() => sync(), Error, "db is down");
  assertEquals(world.calls, []);
});

Deno.test("buildStripeImageUrls: card first, https only, no duplicates, at most 8", () => {
  const gallery = Array.from({ length: 12 }, (_, i) => ({ src: `https://x/${i}.jpg` }));
  assertEquals(
    buildStripeImageUrls({
      image_url: "https://x/card.jpg",
      gallery_images: [{ src: "http://x/insecure.jpg" }, null, {}, gallery[0], { src: "https://x/card.jpg" }, ...gallery],
    }),
    ["https://x/card.jpg", ...gallery.slice(0, 7).map((image) => image.src)],
  );
  assertEquals(buildStripeImageUrls({ image_url: null, gallery_images: null }), []);
});
