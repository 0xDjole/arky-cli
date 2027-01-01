import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { arky, emptyDirectory, spaceId, startServer } from "./helpers/arky.mjs";

const lists = [
  "zones", "markets", "products", "product_variants", "tax_categories", "automations", "collections", "payment_options", "fiscal_devices",
  "experiments", "access_offerings", "layouts", "inboxes",
];

const ownedRoutes = [
  { owner: "products", part: "variants", name: "product-variants", field: "product_id" },
  { owner: "access-offerings", part: "plans", name: "access-plans", field: "access_offering_id" },
  { owner: "layouts", part: "elements", name: "layout-elements", field: "layout_id" },
];

const stored = {
  "payment-options"({ type, provider_id, saved_card_terms, ...body }, card, known) {
    const kept = known?.type ?? (card ? { type: card, provider_id, environment: "test" } : type);
    return { ...body, type: saved_card_terms ? { ...kept, saved_card_terms } : kept };
  },
  "fiscal-devices": (body) => ({ status: "active", ready: true, ...body }),
  experiments: ({ variants, ...body }) => ({
    status: { type: "draft" },
    ...body,
    variants: Object.entries(variants).map(([key, basis_points]) => ({ id: `variant-${key}`, key, basis_points })),
  }),
};

function rowsServer(rows, listed) {
  const writes = [];
  const refused = (status, message) => ({ status, body: { message, error: "REFUSED", status_code: status, validation_errors: [] } });
  const matches = (row, wanted) => Object.entries(wanted).every(([field, value]) => !field.endsWith("_id") || row[field] === value);
  let clock = 1000;
  const answer = ({ method, path, body }) => {
    const [, , , , first, ...others] = path.split("?")[0].split("/");
    const owned = ownedRoutes.find(({ owner, part }) => owner === first && part === others[1]);
    const name = owned?.name ?? first;
    const rest = owned ? others.slice(2) : others;
    const scope = owned ? { [owned.field]: others[0] } : {};
    const asked = { ...Object.fromEntries(new URL(path, "http://arky").searchParams), ...scope };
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
    const save = (sent, card) => {
      const { expected_updated_at, action: _action, ...changed } = sent;
      const known = table.find(({ id }) => id === (sent.id ?? rest[0]));
      if (known && expected_updated_at !== known.updated_at) return refused(409, "Changed");
      const shape = stored[name] ?? ((row) => row);
      if (known) return { body: Object.assign(known, shape(changed, card, known), { updated_at: clock }) };
      const status = name === "indexes" ? { status: { type: "queued" } } : {};
      const row = { space_id: spaceId, ...status, ...scope, ...shape(changed, card), created_at: clock, updated_at: clock };
      table.push(row);
      return { body: row };
    };
    if (name === "layout-elements" && method === "PUT" && !rest.length) {
      writes.push(...body.changes.map((change) => ({ method, name, body: change })));
      const answers = body.changes.map((change) => save(change));
      return answers.find(({ status }) => status) ?? { body: answers.map(({ body: row }) => row) };
    }
    writes.push({ method, name, path: rest.join("/"), body });
    return save(body, method === "POST" ? rest[0] : undefined);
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
    assert.equal("replaces" in writes[0].body, false);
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

const providerId = "88888888-8888-4888-8888-888888888881";
const locationId = "88888888-8888-4888-8888-888888888882";
const terms = { type: "enabled", terms: { bs: "Kartica ostaje sačuvana." } };
const newShop = {
  "payment-option/card.json": {
    id: "33333333-3333-4333-8333-333333333331",
    key: "card",
    type: "stripe",
    status: "active",
    saved_card_terms: terms,
    pays_within: null,
    provider_id: providerId,
  },
  "payment-option/cash.json": { id: "33333333-3333-4333-8333-333333333332", key: "cash", type: { type: "manual" }, status: "active", saved_card_terms: null, pays_within: null },
  "fiscal-device/desk.json": {
    id: "33333333-3333-4333-8333-333333333333",
    location_id: locationId,
    key: "desk",
    type: { type: "croatia_cis", provider_id: providerId, premises_mark: "POSL1", device_mark: "1" },
  },
  "experiment/title.json": {
    id: "33333333-3333-4333-8333-333333333334",
    key: "title",
    goal_action_key: "signup",
    attribution_window: 1_209_600_000,
    variants: { control: 5000, guided: 5000 },
  },
};

test("card payments, fiscal devices and experiments go into an empty space and come back as the same files", async () => {
  const rows = {};
  await withRows(rows, async ({ url, writes }) => {
    const directory = emptyDirectory();
    const options = { url, cwd: directory };
    for (const [file, content] of Object.entries(newShop)) save(directory, `arky/${file}`, content);
    const first = await arky(["apply", "--space-id", spaceId], options);
    assert.equal(first.status, 0, JSON.stringify(first.error));
    assert.equal(first.answer.created.length, 4);
    const card = writes.find(({ body }) => body.key === "card");
    assert.equal(card.path, "stripe");
    assert.deepEqual(card.body, {
      provider_id: providerId,
      id: newShop["payment-option/card.json"].id,
      key: "card",
      status: "active",
      saved_card_terms: terms,
    });
    assert.deepEqual(writes.find(({ body }) => body.key === "cash").body, { id: rows["payment-options"][1].id, key: "cash", type: { type: "manual" }, status: "active" });

    const again = await arky(["apply", "--space-id", spaceId], options);
    assert.deepEqual(again.answer, { dry_run: false, created: [], updated: [], unchanged: 4, hidden: [] });
    assert.equal(writes.length, 4);

    rows["fiscal-devices"].push({ ...rows["fiscal-devices"][0], id: "33333333-3333-4333-8333-333333333335", key: "old-desk", status: "archived" });
    const copy = emptyDirectory();
    const pulled = await arky(["pull", "--space-id", spaceId], { url, cwd: copy });
    assert.equal(pulled.status, 0, JSON.stringify(pulled.error));
    assert.deepEqual(pulled.answer.saved, { "payment-option": 2, "fiscal-device": 1, experiment: 1 });
    for (const [file, content] of Object.entries(newShop)) assert.deepEqual(JSON.parse(readFileSync(join(copy, "arky", file), "utf8")), content);
  });
});

test("a card payment keeps its login, a device can be renamed, and an experiment shares its visitors anew", async () => {
  const rows = {};
  await withRows(rows, async ({ url, writes }) => {
    const directory = emptyDirectory();
    const options = { url, cwd: directory };
    for (const [file, content] of Object.entries(newShop)) save(directory, `arky/${file}`, content);
    await arky(["apply", "--space-id", spaceId], options);
    const { saved_card_terms: _terms, pays_within: _pw, ...card } = newShop["payment-option/card.json"];
    save(directory, "arky/payment-option/card.json", { ...card, status: "disabled" });
    save(directory, "arky/fiscal-device/desk.json", { ...newShop["fiscal-device/desk.json"], key: "front-desk" });
    save(directory, "arky/experiment/title.json", { ...newShop["experiment/title.json"], variants: { control: 2000, guided: 8000 } });
    const changed = await arky(["apply", "--space-id", spaceId], options);
    assert.equal(changed.status, 0, JSON.stringify(changed.error));
    assert.deepEqual(changed.answer.updated, [
      { file: "arky/payment-option/card.json", fields: ["status"] },
      { file: "arky/fiscal-device/desk.json", fields: ["key"] },
      { file: "arky/experiment/title.json", fields: ["variants.control", "variants.guided"] },
    ]);
    const sent = writes.filter(({ method }) => method === "PUT").map(({ body: { expected_updated_at: _version, ...body } }) => body);
    assert.deepEqual(sent[0], { status: "disabled", saved_card_terms: terms, pays_within: null });
    assert.deepEqual(sent[1], { key: "front-desk" });
    assert.deepEqual(sent[2].variants, { control: 2000, guided: 8000 });

    save(directory, "arky/payment-option/card.json", { ...card, status: "disabled", provider_id: locationId });
    const moved = await arky(["apply", "--space-id", spaceId], options);
    assert.equal(moved.status, 2);
    assert.match(moved.error.error.message, /provider_id cannot change/);
  });
});

test("a file without an id finds its variant, plan, element, inbox and message rule by key", async () => {
  const product = { ...stamps, id: "66666666-6666-4666-8666-666666666661", key: "crown" };
  const offering = { ...stamps, id: "66666666-6666-4666-8666-666666666663", key: "club" };
  const layout = { ...stamps, id: "66666666-6666-4666-8666-666666666665", key: "ground-floor" };
  const seat = { type: { type: "seat" } };
  const rows = {
    products: [product],
    "product-variants": [{ ...stamps, id: "66666666-6666-4666-8666-666666666662", product_id: product.id, key: "small" }],
    "access-offerings": [offering],
    "access-plans": [{ ...stamps, id: "66666666-6666-4666-8666-666666666664", access_offering_id: offering.id, key: "monthly", position: 0 }],
    layouts: [layout],
    "layout-elements": [{ ...stamps, id: "66666666-6666-4666-8666-666666666666", layout_id: layout.id, key: "chair-1", ...seat }],
    inboxes: [{ ...stamps, id: "66666666-6666-4666-8666-666666666667", key: "support" }],
    automations: [{ ...stamps, id: "66666666-6666-4666-8666-666666666668", key: "receipt" }],
  };
  await withRows(rows, async ({ url, writes }) => {
    const directory = emptyDirectory();
    const options = { url, cwd: directory };
    save(directory, "arky/product-variant/crown/small.json", { product_id: product.id, key: "small" });
    save(directory, "arky/access-plan/club/monthly.json", { access_offering_id: offering.id, key: "monthly", position: 0 });
    save(directory, "arky/layout-element/ground-floor/chair-1.json", { layout_id: layout.id, key: "chair-1", ...seat });
    save(directory, "arky/inbox/support.json", { key: "support" });
    save(directory, "arky/automation/receipt.json", { key: "receipt" });
    const found = await arky(["apply", "--space-id", spaceId], options);
    assert.equal(found.status, 0, JSON.stringify(found.error));
    assert.deepEqual(found.answer, { dry_run: false, created: [], updated: [], unchanged: 5, hidden: [] });
    assert.equal(writes.length, 0);

    save(directory, "arky/layout-element/ground-floor/chair-1.json", { layout_id: layout.id, key: "chair-1", type: { type: "bench" } });
    save(directory, "arky/layout-element/ground-floor/chair-2.json", { layout_id: layout.id, key: "chair-2", ...seat });
    const placed = await arky(["apply", "--space-id", spaceId], options);
    assert.equal(placed.status, 0, JSON.stringify(placed.error));
    assert.deepEqual(placed.answer.created, ["arky/layout-element/ground-floor/chair-2.json"]);
    assert.deepEqual(placed.answer.updated, [{ file: "arky/layout-element/ground-floor/chair-1.json", fields: ["type.type"] }]);
    const [moved, added] = rows["layout-elements"];
    assert.deepEqual([moved.key, moved.type], ["chair-1", { type: "bench" }]);
    assert.match(added.id, /^[0-9a-f-]{36}$/);
    assert.equal(added.layout_id, layout.id);

    save(directory, "arky/layout-element/ground-floor/chair-1.json", { id: moved.id, layout_id: layout.id, key: "bench-1" });
    const renamed = await arky(["apply", "--space-id", spaceId], options);
    assert.equal(renamed.status, 0, JSON.stringify(renamed.error));
    assert.deepEqual(renamed.answer.updated, [{ file: "arky/layout-element/ground-floor/chair-1.json", fields: ["key"] }]);
    const [bench] = rows["layout-elements"];
    assert.deepEqual([bench.id, bench.key, bench.type], [moved.id, "bench-1", { type: "bench" }]);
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
    type: "webhook",
    nodes: [{
      id: "88888888-8888-4888-8888-888888888889",
      space_id: spaceId,
      automation_id: "88888888-8888-4888-8888-888888888888",
      key: "deliver",
      type: {
        type: "send_webhook",
        encrypted_url: "x",
        encrypted_headers: {},
        encrypted_secret: "x",
        previous_secret: { type: "none" },
      },
      created_at: 1,
      updated_at: 1,
    }],
    status: { type: "active", since: 1 },
  };
  const rows = { markets: [market], zones: [{ ...stamps, ...zone }], automations: [webhook] };
  await withRows(rows, async ({ url, writes }) => {
    const directory = emptyDirectory();
    save(directory, "arky/tax-category/gone.json", { key: "gone" });
    const pulled = await arky(["pull", "--space-id", spaceId], { url, cwd: directory });
    assert.equal(pulled.status, 0, JSON.stringify(pulled.error));
    assert.deepEqual(pulled.answer.saved, { market: 1, zone: 1 });
    assert.deepEqual(pulled.answer.skipped, [{ part: "automation", item: "to-erp", field: "nodes[0].type" }]);
    assert.deepEqual(pulled.answer.not_in_space, ["arky/tax-category/gone.json"]);
    assert.deepEqual(pulled.answer.not_pulled, ["files", "space_settings", "companies", "team"]);
    assert.ok(pulled.answer.unlisted.some(({ part }) => part === "location"));
    const saved = JSON.parse(readFileSync(join(directory, "arky/zone/eu/a-zone.json"), "utf8"));
    assert.deepEqual(saved, zone);
    assert.equal(existsSync(join(directory, "arky/automation")), false);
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
    save(directory, "arky/everyone-access-grant/doctors.json", { parties: [], access_ids: [] });
    const noId = await arky(["apply", "--space-id", spaceId], { url, cwd: directory });
    assert.equal(noId.status, 2);
    assert.equal(noId.error.file, "arky/everyone-access-grant/doctors.json");
    assert.deepEqual(noId.error.applied.created, ["arky/tax-category/standard.json"]);
  });
});

test("applying an automation whose nodes return in another order detects no false diff", async () => {
  const automationId = "99999999-9999-4999-8999-999999999999";
  const nodeA = {
    id: "33333333-3333-4333-8333-333333333333",
    space_id: spaceId,
    automation_id: automationId,
    key: "first",
    type: { type: "function", next: { type: "node", automation_node_id: "44444444-4444-4444-8444-444444444444" } },
    created_at: 1,
    updated_at: 1,
  };
  const nodeB = {
    id: "44444444-4444-4444-8444-444444444444",
    space_id: spaceId,
    automation_id: automationId,
    key: "second",
    type: { type: "function_return", value: { type: "literal", value: true } },
    created_at: 1,
    updated_at: 1,
  };
  const rows = {
    automations: [{
      ...stamps,
      id: automationId,
      key: "check-fn",
      type: "function",
      status: { type: "draft" },
      nodes: [nodeB, nodeA],
    }],
  };
  await withRows(rows, async ({ url, writes }) => {
    const directory = emptyDirectory();
    save(directory, "arky/automation/check-fn.json", {
      key: "check-fn",
      type: "function",
      status: "draft",
      nodes: [
        { key: "first", type: { type: "function", next: { type: "node", node_key: "second" } } },
        { key: "second", type: { type: "function_return", value: { type: "literal", value: true } } },
      ],
    });
    const applied = await arky(["apply", "--space-id", spaceId, "--dry-run"], { url, cwd: directory });
    assert.equal(applied.status, 0, JSON.stringify(applied.error));
    assert.deepEqual(applied.answer.updated, []);
    assert.equal(applied.answer.unchanged, 1);
    assert.equal(writes.length, 0);
  });
});

test("pull and apply convert locations with OptionalText addresses and collections with stored field metadata without false diffs (APP-20)", async () => {
  const collectionId = "77777777-7777-4777-8777-777777777771";
  const fieldId = "77777777-7777-4777-8777-777777777772";
  const rows = {
    locations: [{
      ...stamps,
      id: locationId,
      key: "main",
      address: {
        name: { type: "text", text: "Main Clinic" },
        company: { type: "none" },
        street1: { type: "text", text: "Titova 1" },
        street2: { type: "none" },
        city: { type: "text", text: "Sarajevo" },
        state: { type: "none" },
        postal_code: { type: "text", text: "71000" },
        country: "BA",
        phone: { type: "phone", number: "+38761111222" },
        email: { type: "none" },
      },
      timezone: "Europe/Sarajevo",
      fiscal: { type: "none" },
      status: { type: "active" },
      closed_days: [],
    }],
    collections: [{
      ...stamps,
      id: collectionId,
      key: "notes",
      status: { type: "active" },
      audit: { type: "none" },
      fields: [{
        id: fieldId,
        space_id: spaceId,
        collection_id: collectionId,
        parent: { type: "top_level" },
        position: 0,
        key: "summary",
        label: { en: "Summary" },
        type: { type: "text", required: true, length: { type: "max", max: 120 }, pattern: { type: "none" } },
        created_at: 1,
        updated_at: 1,
      }],
    }],
  };
  await withRows(rows, async ({ url, writes }) => {
    const directory = emptyDirectory();
    const pulled = await arky(["pull", "--space-id", spaceId], { url, cwd: directory });
    assert.equal(pulled.status, 0, JSON.stringify(pulled.error));
    assert.deepEqual(pulled.answer.saved, { collection: 1, location: 1 });
    assert.deepEqual(pulled.answer.skipped, []);
    const savedLocation = JSON.parse(readFileSync(join(directory, "arky/location/main.json"), "utf8"));
    assert.equal(savedLocation.address.street1, "Titova 1");
    assert.equal(savedLocation.address.street2, null);
    const savedCollection = JSON.parse(readFileSync(join(directory, "arky/collection/notes.json"), "utf8"));
    assert.equal("space_id" in savedCollection.fields[0], false);
    const applied = await arky(["apply", "--space-id", spaceId, "--dry-run"], { url, cwd: directory });
    assert.equal(applied.status, 0, JSON.stringify(applied.error));
    assert.deepEqual(applied.answer.updated, []);
    assert.equal(applied.answer.unchanged, 2);
    assert.equal(writes.length, 0);
  }, [...lists, "locations"]);
});

test("applying an access definition whose rules return sorted by id detects no false diff (APP-28)", async () => {
  const accessId = "99999999-9999-4999-8999-999999999991";
  const ruleA = "11111111-1111-4111-8111-111111111111";
  const ruleB = "22222222-2222-4222-8222-222222222222";
  const rows = {
    access: [{
      ...stamps,
      id: accessId,
      key: "staff",
      conditions: [],
      rules: [
        { id: ruleA, space_id: spaceId, access_id: accessId, type: { type: "orders", action: "read" }, created_at: 1, updated_at: 1 },
        { id: ruleB, space_id: spaceId, access_id: accessId, type: { type: "payments", action: "read" }, created_at: 1, updated_at: 1 },
      ],
    }],
  };
  await withRows(rows, async ({ url, writes }) => {
    const directory = emptyDirectory();
    save(directory, "arky/access/staff.json", {
      key: "staff",
      conditions: [],
      rules: [
        { id: ruleB, type: { type: "payments", action: "read" } },
        { id: ruleA, type: { type: "orders", action: "read" } },
      ],
    });
    const applied = await arky(["apply", "--space-id", spaceId, "--dry-run"], { url, cwd: directory });
    assert.equal(applied.status, 0, JSON.stringify(applied.error));
    assert.deepEqual(applied.answer.updated, []);
    assert.equal(applied.answer.unchanged, 1);
    assert.equal(writes.length, 0);
  }, [...lists, "access"]);
});

test("pull paginates with limit 32, disambiguates duplicate keys, skips indexes with required filters, and updates prepaid payment options", async () => {
  const indexA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
  const indexB = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
  const prepaidId = "33333333-3333-4333-8333-333333333339";
  const id1 = "44444444-4444-4444-8444-444444444441";
  const id2 = "44444444-4444-4444-8444-444444444442";
  const extraProduct = (i) => ({ ...stamps, id: `44444444-4444-4444-8444-${String(100 + i).padStart(12, "0")}`, key: `item-${i}`, status: { type: "active" } });
  const allProducts = [{ ...stamps, id: id1, key: "mug", status: { type: "active" } }, { ...stamps, id: id2, key: "mug", status: { type: "draft" } }, ...Array.from({ length: 32 }, (_, i) => extraProduct(i))];
  const indexes = [
    { id: indexA, key: "products-filtered", status: { type: "ready" }, type: { type: "product_search", required: [{ collection_id: "c1", link_field_id: "l1", field_id: "f1", record_ids: ["r1"] }], links: [], embedding: { type: "none" } } },
    { id: indexB, key: "products-all", status: { type: "ready" }, type: { type: "product_search", required: [], links: [], embedding: { type: "none" } } },
  ];
  const prepaidOption = { ...stamps, id: prepaidId, key: "invoice-prepaid", status: "active", type: { type: "manual_prepaid", pays_within: 86_400_000 } };
  const queryRequests = [];
  const server = await startServer(({ method, path, body }) => {
    const clean = path.split("?")[0];
    if (clean.endsWith("/indexes/available")) {
      const target = new URL(path, "http://arky").searchParams.get("target");
      if (target === "products") return { body: [{ id: indexA, key: "products-filtered", type: "list" }, { id: indexB, key: "products-all", type: "list" }] };
      if (target === "payment_options") return { body: [{ id: "1", key: "all-payment-options", type: "list" }] };
      return { body: [] };
    }
    if (method === "GET" && clean.endsWith("/indexes")) return { body: { items: indexes, cursor: null } };
    if (method === "POST" && clean.endsWith("/products/query")) {
      queryRequests.push(body);
      assert.equal(body.index, "products-all");
      const limit = body.limit ?? 32;
      const offset = body.cursor ? Number(body.cursor) : 0;
      const items = allProducts.slice(offset, offset + limit);
      const next = offset + items.length < allProducts.length ? String(offset + items.length) : null;
      return { body: { items, cursor: next } };
    }
    if (method === "POST" && clean.endsWith("/payment-options/query")) return { body: { items: [prepaidOption], cursor: null } };
    return { body: { items: [], cursor: null } };
  });
  try {
    const directory = emptyDirectory();
    const pulled = await arky(["pull", "--space-id", spaceId], { url: server.url, cwd: directory });
    assert.equal(pulled.status, 0, JSON.stringify(pulled.error));
    assert.equal(pulled.answer.saved.product, 34);
    assert.deepEqual(queryRequests.map((q) => [q.limit, q.cursor ?? null]), [[32, null], [32, "32"]]);
    assert.equal(existsSync(join(directory, `arky/product/mug--${id1}.json`)), true);
    assert.equal(existsSync(join(directory, `arky/product/mug--${id2}.json`)), true);
    const prepaid = JSON.parse(readFileSync(join(directory, "arky/payment-option/invoice-prepaid.json"), "utf8"));
    assert.equal(prepaid.pays_within, 86_400_000);
  } finally {
    await server.close();
  }
  const rows = { "payment-options": [prepaidOption] };
  await withRows(rows, async ({ url, writes }) => {
    const directory = emptyDirectory();
    const pulled = await arky(["pull", "--space-id", spaceId], { url, cwd: directory });
    assert.equal(pulled.status, 0, JSON.stringify(pulled.error));
    const prepaid = JSON.parse(readFileSync(join(directory, "arky/payment-option/invoice-prepaid.json"), "utf8"));
    save(directory, "arky/payment-option/invoice-prepaid.json", { ...prepaid, pays_within: 172_800_000 });
    const updated = await arky(["apply", "--space-id", spaceId], { url, cwd: directory });
    assert.equal(updated.status, 0, JSON.stringify(updated.error));
    const prepaidWrite = writes.find((entry) => entry.name === "payment-options" && entry.path === prepaidId);
    assert.deepEqual(prepaidWrite?.body, { expected_updated_at: 1, status: "active", saved_card_terms: null, pays_within: 172_800_000 });
  }, ["payment_options"]);
});
