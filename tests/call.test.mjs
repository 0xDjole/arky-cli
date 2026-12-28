import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { arky, emptyDirectory, spaceId, startServer } from "./helpers/arky.mjs";

const id = "22222222-2222-4222-8222-222222222222";

async function withServer(answer, run) {
  const server = await startServer(answer);
  try {
    await run(server);
  } finally {
    await server.close();
  }
}

test("flags make the call and the answer is printed as JSON", async () => {
  await withServer(
    () => ({ body: { id, key: "bih" } }),
    async ({ url, requests }) => {
      const { status, answer } = await arky(["market", "get", "--space-id", spaceId, "--id", id], { url });
      assert.equal(status, 0);
      assert.deepEqual(answer, { id, key: "bih" });
      assert.equal(requests.length, 1);
      assert.equal(requests[0].method, "GET");
      assert.equal(requests[0].path, `/v1/spaces/${spaceId}/markets/${id}`);
      assert.equal(requests[0].token, "Bearer agent-token");
    },
  );
});

test("a record comes from a file or is piped in, and flags win over it", async () => {
  await withServer(
    ({ body }) => ({ body }),
    async ({ url, requests }) => {
      const directory = emptyDirectory();
      const record = { space_id: spaceId, id, key: "from-file", areas: [{ type: "country", country: "ba" }], market_id: id, status: { type: "active" } };
      const file = join(directory, "zone.json");
      writeFileSync(file, JSON.stringify(record));
      const fromFile = await arky(["zone", "create", "--input", file, "--key", "from-flag"], { url });
      assert.equal(fromFile.status, 0);
      assert.equal(requests[0].body.key, "from-flag");
      assert.deepEqual(requests[0].body.areas, record.areas);
      const piped = await arky(["zone", "create", "--input", "-"], { url, input: JSON.stringify(record) });
      assert.equal(piped.status, 0);
      assert.equal(requests[1].body.key, "from-file");
      const asFlag = await arky(
        [
          "zone", "create", `--space-id=${spaceId}`, "--id", id, "--market-id", id, "--key", "a",
          "--areas", JSON.stringify(record.areas), "--status", JSON.stringify(record.status),
        ],
        { url },
      );
      assert.equal(asFlag.status, 0);
      assert.deepEqual(requests[2].body.areas, record.areas);
    },
  );
});

test("a refused call prints Arky's code and fails", async () => {
  await withServer(
    () => ({
      status: 409,
      body: { message: "The key is taken", error: "MARKET.KEY_TAKEN", status_code: 409, validation_errors: [] },
    }),
    async ({ url }) => {
      const { status, answer, error } = await arky(["market", "get", "--space-id", spaceId, "--id", id], { url });
      assert.equal(status, 1);
      assert.equal(answer, undefined);
      assert.deepEqual(error, { error: { code: "MARKET.KEY_TAKEN", message: "The key is taken", status: 409 } });
    },
  );
});

test("a file is given as its path", async () => {
  await withServer(
    () => ({ body: { id, space_id: spaceId, type: { type: "public_image" } } }),
    async ({ url, requests }) => {
      const directory = emptyDirectory();
      writeFileSync(join(directory, "logo.png"), "picture bytes");
      const { status } = await arky(
        ["media", "create", "--space-id", spaceId, "--id", id, "--type", "public", "--file", "logo.png"],
        { url, cwd: directory },
      );
      assert.equal(status, 0);
      assert.match(requests[0].body, /filename="logo\.png"/);
      assert.match(requests[0].body, /image\/png/);
      assert.match(requests[0].body, /picture bytes/);
    },
  );
});

test("a server that does not answer fails with a code", async () => {
  const { status, error } = await arky(["market", "get", "--space-id", spaceId, "--id", id], { url: "http://127.0.0.1:9" });
  assert.equal(status, 1);
  assert.equal(typeof error.error.code, "string");
});

test("--order-token and --headers pass RequestOptions headers through to the SDK call", async () => {
  const orderToken = `arky_ot_${"a".repeat(42)}A`;
  await withServer(
    () => ({ body: { id } }),
    async ({ url, requests }) => {
      const { status, error } = await arky(
        ["order", "get", "--space-id", spaceId, "--id", id, "--order-token", orderToken, "--headers", '{"x-trace":"cli-1"}'],
        { url },
      );
      assert.equal(status, 0, JSON.stringify(error));
      assert.equal(requests.length, 1);
      assert.equal(requests[0].headers["x-arky-order-token"], orderToken);
      assert.equal(requests[0].headers["x-trace"], "cli-1");
    },
  );
});
