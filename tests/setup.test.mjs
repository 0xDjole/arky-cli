import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { arky, emptyDirectory, spaceId, startServer } from "./helpers/arky.mjs";

const lists = {
  zones: "zones",
  markets: "markets",
  tax_categories: "tax-categories",
  message_rules: "message-rules",
  collections: "collections",
};

function rowsServer(rows) {
  const writes = [];
  const missing = { status: 404, body: { message: "Not found", error: "NOT_FOUND", status_code: 404, validation_errors: [] } };
  let clock = 1000;
  const answer = ({ method, path, body }) => {
    const [, , , , name, ...rest] = path.split("?")[0].split("/");
    if (name === "indexes" && rest[0] === "available") {
      const target = new URL(path, "http://arky").searchParams.get("target");
      return { body: lists[target] ? [{ id: "1", key: `all-${target}`, type: "list" }] : [] };
    }
    const table = (rows[name] ??= []);
    if (method === "POST" && rest[0] === "query") return { body: { items: table, cursor: null } };
    if (method === "GET" && !rest.length) return { body: { items: table, cursor: null } };
    if (method === "GET") {
      const row = rest[0] === "by-key" ? table.find(({ key }) => key === rest[1]) : table.find(({ id }) => id === rest[0]);
      return row ? { body: row } : missing;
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

async function withRows(rows, run) {
  const { answer, writes } = rowsServer(rows);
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

test("pull saves the setup, and applying it unchanged writes nothing", async () => {
  const stamps = { space_id: spaceId, created_at: 1, updated_at: 1 };
  const webhook = {
    ...stamps,
    id: "88888888-8888-4888-8888-888888888888",
    key: "to-erp",
    type: { type: "webhook", events: [], encrypted_url: "x", encrypted_headers: {}, encrypted_secret: "x" },
    status: { type: "active" },
  };
  const rows = { zones: [{ ...stamps, ...zone }], "message-rules": [webhook] };
  await withRows(rows, async ({ url, writes }) => {
    const directory = emptyDirectory();
    save(directory, "arky/tax-category/gone.json", { key: "gone" });
    const pulled = await arky(["pull", "--space-id", spaceId], { url, cwd: directory });
    assert.equal(pulled.status, 0, JSON.stringify(pulled.error));
    assert.deepEqual(pulled.answer.saved, { zone: 1 });
    assert.deepEqual(pulled.answer.skipped, [{ part: "message-rule", item: "to-erp", field: "type" }]);
    assert.deepEqual(pulled.answer.not_in_space, ["arky/tax-category/gone.json"]);
    assert.ok(pulled.answer.unlisted.some(({ part }) => part === "product"));
    const saved = JSON.parse(readFileSync(join(directory, "arky/zone/a-zone.json"), "utf8"));
    assert.deepEqual(saved, zone);
    assert.equal(existsSync(join(directory, "arky/message-rule")), false);
    const applied = await arky(["apply", "--space-id", spaceId, "--dry-run"], { url, cwd: directory });
    assert.deepEqual(applied.answer.updated, []);
    assert.equal(applied.answer.unchanged, 1);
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
