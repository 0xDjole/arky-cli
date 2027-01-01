import assert from "node:assert/strict";
import test from "node:test";
import { arky } from "./helpers/arky.mjs";

test("the first help lists every group of commands", async () => {
  const { status, answer } = await arky(["--help"]);
  assert.equal(status, 0);
  assert.ok(answer.commands.product.includes("create"));
  assert.ok(answer.commands["space-grants"].includes("find"));
  assert.ok(answer.commands["space-plan"].includes("get"));
  assert.ok(answer.commands["fiscal-device token"].includes("revoke"));
  assert.deepEqual(Object.keys(answer.own_commands), ["describe", "login", "pull", "apply"]);
});

test("a group lists its commands", async () => {
  const { answer } = await arky(["order"]);
  assert.ok(answer.commands.order.includes("cancel"));
  assert.ok(answer.commands["order fiscal-receipt"].includes("correct"));
});

test("a command shows every field with its type, allowed values and an example", async () => {
  const { status, answer } = await arky(["market", "create", "--help"]);
  assert.equal(status, 0);
  assert.equal(answer.sdk, "space.market.create");
  assert.equal(answer.fields.key.flag, "--key");
  assert.equal(answer.fields.key.required, true);
  assert.ok(answer.fields.currency.type.one_of.includes("eur"));
  assert.equal(answer.fields.seller.type, "<MarketSeller>");
  assert.ok("timezone" in answer.models.MarketSeller);
  assert.equal(answer.example.input.key, "main");
  assert.equal(typeof answer.example.input.seller.name, "string");
});

test("describe shows a model with everything it uses", async () => {
  const { answer } = await arky(["describe", "product-variant"]);
  assert.equal(Object.keys(answer)[0], "ProductVariant");
  assert.ok("fulfillment" in answer.ProductVariant);
  assert.ok("ProductFulfillment" in answer);
});

test("describe without a model lists the models", async () => {
  const { answer } = await arky(["describe"]);
  assert.ok(answer.models.includes("Order"));
});

test("a wrong command, flag or missing field fails as wrong usage and says what exists", async () => {
  const command = await arky(["market", "creat", "--key", "main"]);
  assert.equal(command.status, 2);
  assert.ok(command.error.error.near.includes("arky market create"));
  const flag = await arky(["market", "get", "--spce-id", "1"]);
  assert.equal(flag.status, 2);
  assert.ok(flag.error.error.flags.includes("--space-id"));
  const missing = await arky(["market", "get", "--id", "1"]);
  assert.equal(missing.status, 2);
  assert.equal(missing.error.error.message, "Missing --space-id");
  const model = await arky(["describe", "productt"]);
  assert.equal(model.status, 2);
});
