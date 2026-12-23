import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { arky, emptyDirectory, spaceId, startServer } from "./helpers/arky.mjs";

const lists = ["zones", "markets", "products", "product_variants", "tax_categories", "message_rules", "collections"];

function rowsServer(rows, listed) {
  const writes = [];
  const refused = (status, message) => ({ status, body: { message, error: "REFUSED", status_code: status, validation_errors: [] } });
  const matches = (row, wanted) => Object.entries(wanted).every(([field, value]) => !field.endsWith("_id") || row[field] === value);
  let clock = 1000;
  const answer = ({ method, path, body }) => {
    const [, , , , name, ...rest] = path.split("?")[0].split("/");
    const asked = Object.fromEntries(new URL(path, "http://arky").searchParams);
    if (name === "indexes" && rest[0] === "available") {
      const { target, collection_id: _collection, ...unknown } = asked;
      if (Object.keys(unknown).length) return refused(400, `Unknown field ${Object.keys(unknown)}`);
      return { body: listed.includes(target) ? [{ id: "1", key: `all-${target}`, type: "list" }] : [] };
    }
    const table = (rows[name] ??= []);
    if (method === "POST" && rest[0] === "query") return { body: { items: table.filter((row) => matches(row, body)), cursor: null } };
    if (method === "GET" && !rest.length) return { body: { items: table.filter((row) => matches(row, asked)), cursor: null } };
    if (method === "GET") {
      const byKey = rest[0] === "by-key";
      if (byKey && name === "zones" && !asked.market_id) return refused(400, "Missing market_id");
      const row = byKey ? table.find((found) => found.key === rest[1] && matches(found, asked)) : table.find(({ id }) => id === rest[0]);
      return row ? { body: row } : refused(404, "Not found");
    }
    clock += 1;
    writes.push({ method, name, body });
    if (method === "POST") {
      const status = name === "indexes" ? { status: { type: "queued" } } : {};
      const row = { space_id: spaceId, ...status, ...body, created_at: clock, updated_at: clock };
      table.push(row);
      return { body: row };
    }
    const row = table.find(({ id }) => id === rest[0]);
    if (body.expected_updated_at !== row.updated_at) return { status: 409, body: { message: "Changed", error: "CONFLICT", status_code: 409, validation_errors: [] } };
    const { expected_updated_at: _expected, ...changed } = body;
    Object.assign(row, changed, { updated_at: clock });
    return { body: row };
  };
  return { answer, writes };
}

const marketId = "44444444-4444-4444-8444-444444444444";
const zoneId = "55555555-5555-4555-8555-555555555555";

const zone = { id: zoneId, key: "a-zone", market_id: marketId, areas: [{ type: "country", country: "ba" }] };
const taxCategory = { key: "standard" };

function save(directory, file, content) {
  mkdirSync(dirname(join(directory, file)), { recursive: true });
  writeFileSync(join(directory, file), JSON.stringify(content));
}

async function withRows(rows, run, listed = lists) {
  const { answer, writes } = rowsServer(rows, listed);
  const server = await startServer(answer);
  try {
    await run({ url: server.url, writes });
  } finally {
    await server.close();
  }
}

test("apply creates what is missing, changes what differs, and a second apply writes nothing", async () => {
  const rows = {};
  await withRows(rows, async ({ url, writes }) => {
    const directory = emptyDirectory();
    const options = { url, cwd: directory };
    save(directory, "arky/zone/a-zone.json", zone);
    save(directory, "arky/tax-category/standard.json", taxCategory);

    const dry = await arky(["apply", "--space-id", spaceId, "--dry-run"], options);
    assert.equal(dry.status, 0, JSON.stringify(dry.error));
    assert.deepEqual(dry.answer.created.toSorted(), ["arky/tax-category/standard.json", "arky/zone/a-zone.json"]);
    assert.equal(writes.length, 0);

    const first = await arky(["apply", "--space-id", spaceId], options);
    assert.equal(first.status, 0, JSON.stringify(first.error));
    assert.equal(first.answer.created.length, 2);
    assert.equal(writes.length, 2);
    assert.match(rows["tax-categories"][0].id, /^[0-9a-f-]{36}$/);

    const second = await arky(["apply", "--space-id", spaceId], options);
    assert.deepEqual(second.answer, { dry_run: false, created: [], updated: [], unchanged: 2, hidden: [] });
    assert.equal(writes.length, 2);

    save(directory, "arky/zone/a-zone.json", { ...zone, areas: [{ type: "country", country: "hr" }] });
    const third = await arky(["apply", "--space-id", spaceId], options);
    assert.deepEqual(third.answer.updated, [{ file: "arky/zone/a-zone.json", fields: ["areas[0].country"] }]);
    assert.equal(rows.zones[0].areas[0].country, "hr");
  });
});

test("an item is created after the item it names", async () => {
  await withRows({}, async ({ url, writes }) => {
    const directory = emptyDirectory();
    const first = "66666666-6666-4666-8666-666666666666";
    save(directory, "arky/tax-category/a.json", { id: "77777777-7777-4777-8777-777777777777", key: first });
    save(directory, "arky/tax-category/b.json", { id: first, key: "b" });
    const { status, error } = await arky(["apply", "--space-id", spaceId], { url, cwd: directory });
    assert.equal(status, 0, JSON.stringify(error));
    assert.deepEqual(writes.map(({ body }) => body.key), ["b", first]);
  });
});

test("a changed index is replaced by a new one, and one still being built is left alone", async () => {
  const collection_id = "99999999-9999-4999-8999-999999999999";
  const ready = {
    space_id: spaceId,
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    key: "by-email",
    type: { type: "record_lookup", collection_id, field_ids: ["a"], unique: false },
    status: { type: "ready" },
    created_at: 1,
    updated_at: 1,
  };
  await withRows({ indexes: [ready] }, async ({ url, writes }) => {
    const directory = emptyDirectory();
    const options = { url, cwd: directory };
    const type = { ...ready.type, unique: true };
    save(directory, "arky/index/by-email.json", { key: "by-email", type });
    const first = await arky(["apply", "--space-id", spaceId], options);
    assert.equal(first.status, 0, JSON.stringify(first.error));
    assert.deepEqual(first.answer.updated, [{ file: "arky/index/by-email.json", fields: ["type.unique"] }]);
    assert.deepEqual(writes[0].body.replaces, { type: "replaces", index_id: ready.id });
    const second = await arky(["apply", "--space-id", spaceId], options);
    assert.equal(second.answer.unchanged, 1);
    assert.equal(writes.length, 1);
  });
});

const stamps = { space_id: spaceId, created_at: 1, updated_at: 1 };
const market = { ...stamps, id: marketId, key: "eu" };

test("two markets keep their own zone with the same key, and a variant stands under its product", async () => {
  const otherMarket = { ...stamps, id: "44444444-4444-4444-8444-444444444445", key: "us" };
  const otherZone = { ...zone, id: "55555555-5555-4555-8555-555555555556", market_id: otherMarket.id, areas: [{ type: "country", country: "us" }] };
  const product = { ...stamps, id: "66666666-6666-4666-8666-666666666661", key: "crown" };
  const variant = { ...stamps, id: "66666666-6666-4666-8666-666666666662", product_id: product.id, key: "small" };
  const rows = {
    markets: [market, otherMarket],
    zones: [zone, otherZone].map((row) => ({ ...stamps, ...row })),
    products: [product],
    "product-variants": [variant],
  };
  await withRows(rows, async ({ url, writes }) => {
    const directory = emptyDirectory();
    const options = { url, cwd: directory };
    const pulled = await arky(["pull", "--space-id", spaceId], options);
    assert.equal(pulled.status, 0, JSON.stringify(pulled.error));
    assert.deepEqual(pulled.answer.saved, { market: 2, zone: 2, product: 1, "product-variant": 1 });
    const read = (file) => JSON.parse(readFileSync(join(directory, file), "utf8"));
    assert.deepEqual(read("arky/zone/eu/a-zone.json"), zone);
    assert.deepEqual(read("arky/zone/us/a-zone.json"), otherZone);
    assert.equal(read(`arky/product-variant/crown/${variant.key}.json`).id, variant.id);

    save(directory, "arky/zone/us/a-zone.json", { ...otherZone, areas: [{ type: "country", country: "ca" }] });
    const applied = await arky(["apply", "--space-id", spaceId], options);
    assert.equal(applied.status, 0, JSON.stringify(applied.error));
    assert.deepEqual(applied.answer.updated, [{ file: "arky/zone/us/a-zone.json", fields: ["areas[0].country"] }]);
    assert.equal(applied.answer.unchanged, 5);
    assert.equal(writes.length, 1);
    assert.deepEqual(rows.zones.map(({ areas }) => areas[0].country), ["ba", "ca"]);
  });
});

test("a list without an index is named once, however many items it would belong to", async () => {
  const collections = ["service-text", "product-text"].map((key, position) => ({
    ...stamps,
    id: `77777777-7777-4777-8777-77777777777${position}`,
    key,
  }));
  const products = [1, 2].map((number) => ({ ...stamps, id: `66666666-6666-4666-8666-66666666667${number}`, key: `crown-${number}` }));
  const listed = lists.filter((target) => target !== "product_variants");
  await withRows(
    { collections, products },
    async ({ url }) => {
      const pulled = await arky(["pull", "--space-id", spaceId, "--records", "service-text,product-text"], { url, cwd: emptyDirectory() });
      assert.equal(pulled.status, 0, JSON.stringify(pulled.error));
      const named = (part) => pulled.answer.unlisted.filter((entry) => entry.part === part);
      assert.deepEqual(named("product-variant"), [{ part: "product-variant", index_target: "product_variants" }]);
      assert.deepEqual(named("collection-record").map(({ of }) => of), ["service-text", "product-text"]);
    },
    listed,
  );
});

test("pull saves the setup, and applying it unchanged writes nothing", async () => {
  const webhook = {
    ...stamps,
    id: "88888888-8888-4888-8888-888888888888",
    key: "to-erp",
    type: { type: "webhook", events: [], encrypted_url: "x", encrypted_headers: {}, encrypted_secret: "x" },
    status: { type: "active" },
  };
  const rows = { markets: [market], zones: [{ ...stamps, ...zone }], "message-rules": [webhook] };
  await withRows(rows, async ({ url, writes }) => {
    const directory = emptyDirectory();
    save(directory, "arky/tax-category/gone.json", { key: "gone" });
    const pulled = await arky(["pull", "--space-id", spaceId], { url, cwd: directory });
    assert.equal(pulled.status, 0, JSON.stringify(pulled.error));
    assert.deepEqual(pulled.answer.saved, { market: 1, zone: 1 });
    assert.deepEqual(pulled.answer.skipped, [{ part: "message-rule", item: "to-erp", field: "type" }]);
    assert.deepEqual(pulled.answer.not_in_space, ["arky/tax-category/gone.json"]);
    assert.ok(pulled.answer.unlisted.some(({ part }) => part === "location"));
    const saved = JSON.parse(readFileSync(join(directory, "arky/zone/eu/a-zone.json"), "utf8"));
    assert.deepEqual(saved, zone);
    assert.equal(existsSync(join(directory, "arky/message-rule")), false);
    const applied = await arky(["apply", "--space-id", spaceId, "--dry-run"], { url, cwd: directory });
    assert.deepEqual(applied.answer.updated, []);
    assert.equal(applied.answer.unchanged, 2);
    assert.equal(writes.length, 0);
  });
});

test("a refused file is named, with what was already sent", async () => {
  await withRows({}, async ({ url }) => {
    const directory = emptyDirectory();
    save(directory, "arky/tax-category/standard.json", { ...taxCategory, titel: "x" });
    const wrong = await arky(["apply", "--space-id", spaceId], { url, cwd: directory });
    assert.equal(wrong.status, 2);
    assert.match(wrong.error.error.message, /titel/);
    save(directory, "arky/tax-category/standard.json", taxCategory);
    save(directory, "arky/default-access-grant/doctors.json", { parties: [], access_ids: [] });
    const noId = await arky(["apply", "--space-id", spaceId], { url, cwd: directory });
    assert.equal(noId.status, 2);
    assert.equal(noId.error.file, "arky/default-access-grant/doctors.json");
    assert.deepEqual(noId.error.applied.created, ["arky/tax-category/standard.json"]);
  });
});
