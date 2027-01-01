import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { arky, emptyDirectory } from "../helpers/arky.mjs";
import { emailCode, startArky } from "../helpers/local-server.mjs";

const day = 86_400_000;
const hour = 3_600_000;
const minute = 60_000;
const home = emptyDirectory();
const cwd = emptyDirectory();
const id = Object.fromEntries(
  [
    "space", "market", "channel", "location", "tax", "service", "doctor", "offering", "rule", "priceList", "price", "cash",
    "intake", "patientField", "allergiesField", "patient", "cart", "line", "order", "form", "payment",
  ].map((name) => [name, randomUUID()]),
);
let server;

async function run(words, options = {}) {
  const { status, answer, error } = await arky(words, { url: server.settings.TEST_API_URL, token: null, home, cwd, ...options });
  assert.equal(status, 0, `arky ${words.join(" ")}: ${JSON.stringify(error)}`);
  return answer;
}

const send = (command, input) => run([...command.split(" "), "--input", "-"], { input: JSON.stringify(input) });

function file(path, value) {
  const full = join(cwd, "arky", path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, JSON.stringify(value, null, 2));
}

function writeClinic(visitor) {
  const always = { type: "always" };
  const active = { type: "active" };
  const weekdays = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
  const openHours = { location_id: id.location, windows: [{ from: 8 * hour, to: 16 * hour }] };
  file("location/main.json", {
    id: id.location,
    key: "main",
    address: { country: "BA", street1: "Titova 1", city: "Sarajevo", postal_code: "71000" },
    timezone: "Europe/Sarajevo",
    status: active,
  });
  file("tax-category/health.json", {
    id: id.tax,
    key: "health",
    rules: [{ id: randomUUID(), areas: [{ type: "country", country: "BA" }], treatment: { type: "exempt", reason: "Health care" }, schedule: always }],
    status: active,
  });
  file("payment-option/cash.json", { id: id.cash, key: "cash", type: { type: "manual" }, status: "active" });
  file("booking-service/checkup.json", {
    id: id.service,
    key: "checkup",
    status: active,
    length: 30 * minute,
    tax_category_id: id.tax,
    document_item: { type: "named", name: "Pregled", unit: "kom" },
  });
  file("booking-resource/dr-ana.json", {
    id: id.doctor,
    key: "dr-ana",
    type: { type: "general" },
    status: active,
    capacity: { type: "hard", units: 1 },
    schedule: {
      timezone: "Europe/Sarajevo",
      weekly_availability: Object.fromEntries(weekdays.map((name) => [name, [openHours]])),
      date_overrides: {},
      time_off: [],
      daily_limits: [],
    },
  });
  file("booking-offering/checkup-main.json", {
    id: id.offering,
    key: "checkup-main",
    booking_service_id: id.service,
    type: {
      type: "regular",
      holds: { party_confirms_within: 15 * minute, prepared_cart_confirms_within: day, pays_within: 30 * minute, max_per_party: 5 },
      slot_interval: 30 * minute,
    },
    booking_window: { type: "advance_limit", opens_before_start: 60 * day, closes_before_start: hour },
    locations: { type: "all" },
    hours: { type: "all" },
    status: active,
    rules: [
      {
        id: id.rule,
        required: true,
        type: {
          type: "resource",
          candidates: { type: "ids", booking_resource_ids: [id.doctor] },
          demand: { type: "fixed", units: 1 },
          times: [{ type: "until_service_end", from: 0, offset: 0 }],
        },
      },
    ],
  });
  file("price-list/standard.json", {
    id: id.priceList,
    key: "standard",
    status: active,
  });
  file("price/checkup.json", {
    id: id.price,
    price_list_id: id.priceList,
    market_id: id.market,
    target: { type: "booking_offering_per_visit", booking_offering_id: id.offering },
    amount: 5000,
    compare_at: { type: "none" },
    changes: [],
    schedule: always,
    status: active,
    position: 0,
  });
  file("market/bih.json", { id: id.market, key: "bih", countries: ["BA"], payment_option_ids: [id.cash] });
  file("collection/intake.json", {
    id: id.intake,
    key: "intake",
    status: active,
    fields: [
      {
        id: id.patientField,
        parent: { type: "top_level" },
        key: "patient",
        label: { bs: "Pacijent" },
        type: { type: "identity", required: true, unique: true, on_delete: "delete_record" },
      },
      { id: id.allergiesField, parent: { type: "top_level" }, key: "allergies", label: { bs: "Alergije" }, type: { type: "text", required: true, length: { type: "none" }, pattern: { type: "none" } } },
    ],
  });
  const forms = [{ type: "required_once", collection_id: id.intake, link_field_id: id.patientField }];
  file("access/visitor.json", {
    id: visitor.id,
    key: visitor.key,
    conditions: visitor.conditions,
    rules: visitor.rules.map((rule) => ({ id: rule.id, type: rule.type.type === "book_services" ? { ...rule.type, forms } : rule.type })),
  });
}

async function signIn(email, options = {}) {
  const network = server.settings.PUBLIC_ARKY_SPACE_ID;
  await run(["login", "--space-id", network, "--email", email], options);
  const step = await run(["login", "--code", await emailCode({ settings: server.settings, email })], options);
  if (step.pin_needed) await run(["login", "--pin", "4821"], options);
}

async function giveStarterPlan() {
  const { PUBLIC_ARKY_SPACE_ID: network, PUBLIC_ARKY_STARTER_OFFERING_ID: offering, PUBLIC_ARKY_STARTER_PLAN_ID: starter, TEST_ADMIN_EMAIL: email } = server.settings;
  const platform = { home: emptyDirectory() };
  await signIn(email, platform);
  const plan = await run(["access-offering", "get-plan", "--space-id", network, "--access-offering-id", offering, "--id", starter], platform);
  const clinic = await run(["space", "get", "--id", id.space], platform);
  await run(["subscription", "assign", "--input", "-"], {
    ...platform,
    input: JSON.stringify({
      space_id: network,
      id: randomUUID(),
      access_offering_id: offering,
      access_plan_id: starter,
      access_id: plan.access_id,
      subject: { type: "identity", identity_id: clinic.type.identity_id },
      target: { type: "space", space_id: id.space },
      valid_until: { type: "never" },
    }),
  });
}

before(async () => {
  server = await startArky();
});

after(async () => {
  await server?.close();
});

test("a clinic is set up from files, takes a booking with its form and gets paid", async () => {
  const email = `clinic-${Date.now()}@example.com`;
  await signIn(email);

  await send("space create", {
    id: id.space,
    key: `clinic-${Date.now()}`,
    type: { type: "standard", network_space_id: server.settings.PUBLIC_ARKY_SPACE_ID, owner: { type: "caller" }, network_access_ids: [] },
    market: {
      id: id.market,
      key: "bih",
      currency: "bam",
      tax_mode: "inclusive",
      seller: {
        name: "Klinika Ana",
        address: {
          name: { type: "none" },
          company: { type: "text", text: "Klinika Ana" },
          street1: { type: "text", text: "Titova 1" },
          street2: { type: "none" },
          city: { type: "text", text: "Sarajevo" },
          state: { type: "none" },
          postal_code: { type: "text", text: "71000" },
          country: "BA",
          phone: { type: "none" },
          email: { type: "none" },
        },
        timezone: "Europe/Sarajevo",
        invoicing: { type: "none", tax: { type: "none" } },
      },
    },
    sales_channel: { id: id.channel, key: "desk" },
  });
  await giveStarterPlan();

  writeClinic(await run(["access", "get-by-key", "--space-id", id.space, "--key", "visitor"]));
  const files = readdirSync(join(cwd, "arky"), { recursive: true }).filter((name) => name.endsWith(".json")).length;
  const planned = await run(["apply", "--space-id", id.space, "--dry-run"]);
  assert.equal(planned.created.length + planned.updated.length, files, JSON.stringify(planned));
  await run(["apply", "--space-id", id.space]);
  const again = await run(["apply", "--space-id", id.space]);
  assert.deepEqual([again.created, again.updated], [[], []], JSON.stringify(again));

  await send("identities create", { space_id: id.space, id: id.patient });
  const from = Date.now() + day;
  const availability = await run([
    "booking-service", "get-availability", "--space-id", id.space, "--booking-service-id", id.service, "--location-id", id.location,
    "--from", String(from), "--to", String(from + 2 * day),
  ]);
  const slot = availability.booking_resources[0].days.flatMap(({ slots }) => slots)[0];
  assert.equal(slot.to - slot.from, 30 * minute);

  const { cart } = await send("cart create", {
    space_id: id.space,
    id: id.cart,
    identity_id: id.patient,
    party: { type: "identity" },
    sales_channel_id: id.channel,
    market_id: id.market,
    lines: [
      {
        id: id.line,
        price_id: id.price,
        type: { type: "booking", booking_offering_id: id.offering, location_id: id.location, requested_interval: { from: slot.from, to: slot.to }, guests: 1, picks: slot.picks },
      },
    ],
  });

  const first = await run(["cart", "quote", "--space-id", id.space, "--id", id.cart, "--language", "bs"]);
  assert.deepEqual(first.lines[0].forms.map(({ answered }) => answered), [false]);
  await send("collection-record create", {
    space_id: id.space,
    id: id.form,
    collection_id: id.intake,
    key: "emir",
    fields: [
      { id: id.patientField, key: "patient", type: { type: "identity", identity_id: id.patient } },
      { id: id.allergiesField, key: "allergies", type: { type: "text", value: "Penicilin" } },
    ],
  });

  const quote = await run(["cart", "quote", "--space-id", id.space, "--id", id.cart, "--language", "bs"]);
  assert.deepEqual(quote.lines[0].forms.map(({ answered }) => answered), [true]);
  await send("cart checkout", {
    space_id: id.space,
    cart_id: id.cart,
    order_id: id.order,
    order_token: `arky_ot_${randomBytes(32).toString("base64url")}`,
    expected_updated_at: cart.updated_at,
    presentation_digest: quote.presentation_digest,
    language: "bs",
    contact_email: null,
    contact_name: { type: "none" },
    payment: { type: "payment_option", payment_option_id: id.cash, return_url: null, save_payment_method: { type: "dont_save" } },
  });
  await send("payment record", {
    space_id: id.space,
    order_id: id.order,
    fiscal_device_id: null,
    payments: [{ id: id.payment, payment_option_id: id.cash, money: { amount: 5000, currency: "bam" }, method: { type: "cash" }, reference: null }],
  });
  const money = await run(["order", "get-financial-summary", "--space-id", id.space, "--id", id.order]);
  assert.deepEqual([money.total, money.paid, money.outstanding], [5000, 5000, 0]);

  const order = await run(["order", "get", "--space-id", id.space, "--id", id.order]);
  assert.ok(JSON.stringify(order).includes(id.offering), JSON.stringify(order));
  const booked = await run([
    "booking-service", "get-availability", "--space-id", id.space, "--booking-service-id", id.service, "--location-id", id.location,
    "--from", String(slot.from), "--to", String(slot.to),
  ]);
  assert.deepEqual(booked.booking_resources.flatMap(({ days }) => days.flatMap(({ slots }) => slots.map(({ spots }) => spots))), [0]);
});
