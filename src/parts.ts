import { ArkyApiError, toPostalAddressInput, type ArkyClient } from "arky-sdk";
import { call } from "./call";
import { accepted, CannotSave, changes } from "./compare";
import type { Input } from "./input";
import { UsageError } from "./output";
import { commandNamed, inputs, type Shape } from "./shapes";

export interface Part {
  name: string;
  owner?: { part: string; field: string };
  index?: string;
  sent: () => Record<string, Shape>;
  changeable: () => string[];
  list: (space: Space, scope: Input) => Promise<Input[]>;
  current: (space: Space, content: Input) => Promise<Input | undefined>;
  create: (space: Space, content: Input) => Promise<Input>;
  update: (space: Space, content: Input, current: Input) => Promise<unknown>;
}

export class Space {
  private cachedIndexes?: Promise<Input[]>;

  constructor(
    readonly client: ArkyClient,
    readonly id: string,
  ) {}

  send(words: string, input: Input): Promise<unknown> {
    return call(this.client, commandNamed(words), { space_id: this.id, ...input });
  }

  async read(words: string, input: Input): Promise<Input | undefined> {
    try {
      return (await this.send(words, input)) as Input;
    } catch (error) {
      if (error instanceof ArkyApiError && error.statusCode === 404) return undefined;
      throw error;
    }
  }

  async all(words: string, input: Input): Promise<Input[]> {
    const items: Input[] = [];
    let cursor: unknown;
    do {
      const page = (await this.send(words, { ...input, limit: 32, ...(cursor ? { cursor } : {}) })) as Input;
      items.push(...(page.items as Input[]));
      cursor = page.cursor;
    } while (cursor);
    return items;
  }

  private indexes(): Promise<Input[]> {
    this.cachedIndexes ??= this.all("index find", {});
    return this.cachedIndexes;
  }

  async listIndex(target: string, scope: Input): Promise<string | undefined> {
    const available = (await this.send("index available", { target, ...scope })) as { id?: string; key: string; type: string }[];
    const nonLookup = available.filter(({ type }) => !type.endsWith("_lookup"));
    if (nonLookup.length === 0) return undefined;
    try {
      const allIndexes = await this.indexes();
      if (allIndexes.length > 0) {
        const byId = new Map(allIndexes.map((index) => [String(index.id), index]));
        const listable = nonLookup.filter((entry) => {
          const def = entry.id ? byId.get(String(entry.id)) : allIndexes.find((index) => index.key === entry.key && (index.type as Input)?.type === entry.type);
          const required = (def?.type as Input | undefined)?.required;
          return !Array.isArray(required) || required.length === 0;
        });
        const first = listable[0];
        if (first) return first.key;
        if (nonLookup.every((entry) => entry.id && byId.has(String(entry.id)))) return undefined;
      }
    } catch {
      // Fall back to available list when index find is restricted or unavailable
    }
    return nonLookup[0]?.key;
  }
}

const notSaved = new Set(["space_id", "expected_updated_at"]);

function fieldsOf(...commands: string[]): Record<string, Shape> {
  const fields: Record<string, Shape> = {};
  for (const words of commands) {
    for (const choice of inputs(commandNamed(words).input)) {
      for (const [name, shape] of Object.entries(choice.fields)) {
        if (notSaved.has(name)) continue;
        const known = fields[name];
        fields[name] = known === undefined || known === shape ? shape : { cases: [known, shape] };
      }
    }
  }
  return fields;
}

function taken(words: string, content: Input): Input {
  const known = fieldsOf(words);
  return Object.fromEntries(Object.entries(content).filter(([field]) => field in known));
}

export function savedContent(part: Part, item: Input): Input {
  const content: Input = {};
  for (const [name, shape] of Object.entries(part.sent())) {
    if (item[name] !== undefined) content[name] = accepted(item[name], shape, name);
  }
  return content;
}

interface ItemCalls {
  find: string;
  get: string;
  getByKey?: string;
  create: string;
  createByType?: Record<string, string>;
  update: string;
}

interface Listed {
  index?: string;
  filter?: Input;
  owner?: Part["owner"];
  kept?: (item: Input) => boolean;
  asSent?: (item: Input) => Input;
}

function itemPart(name: string, calls: ItemCalls, listed: Listed): Part {
  const { index, filter, owner, kept = () => true, asSent = (item) => item } = listed;
  const { getByKey, createByType = {} } = calls;
  const read = async (space: Space, words: string, content: Input) => {
    const found = await space.read(words, taken(words, content));
    return found && asSent(found);
  };
  return {
    name,
    owner,
    index,
    sent() {
      const fields = fieldsOf(calls.create, ...Object.values(createByType), calls.update);
      const types = Object.keys(createByType);
      return types.length ? { ...fields, type: { cases: [fields.type as Shape, { values: types }] } } : fields;
    },
    changeable: () => Object.keys(fieldsOf(calls.update)),
    list: async (space, scope) => (await space.all(calls.find, { ...scope, ...filter })).filter(kept).map(asSent),
    async current(space, content) {
      if (getByKey && content.key !== undefined) {
        const found = await read(space, getByKey, content);
        if (found || content.id === undefined) return found;
      }
      if (content.id === undefined) throw new UsageError('needs an "id", so that applying it again finds the same item');
      return read(space, calls.get, content);
    },
    async create(space, content) {
      const words = createByType[String(content.type)] ?? calls.create;
      return asSent((await space.send(words, { id: crypto.randomUUID(), ...taken(words, content) })) as Input);
    },
    update(space, content, current) {
      const input: Input = { id: current.id };
      for (const [field, shape] of Object.entries(fieldsOf(calls.update))) {
        if (field === "id") continue;
        const value = content[field] ?? wholeValue(current[field], shape, field);
        if (value !== undefined) input[field] = value;
      }
      const versioned = inputs(commandNamed(calls.update).input).some(({ fields }) => "expected_updated_at" in fields);
      return space.send(calls.update, { ...input, ...(versioned ? { expected_updated_at: current.updated_at } : {}) });
    },
  };
}

function wholeValue(value: unknown, shape: Shape, field: string): unknown {
  if (value === undefined) return undefined;
  try {
    return accepted(value, shape, field);
  } catch (error) {
    if (error instanceof CannotSave) throw new UsageError(`needs "${field}", because Arky does not show all of it`);
    throw error;
  }
}

function identified(name: string, index?: string, owner?: Part["owner"]): Part {
  return itemPart(name, { find: `${name} find`, get: `${name} get`, create: `${name} create`, update: `${name} update` }, { index, owner });
}

function keyed(name: string, index: string, owner?: Part["owner"]): Part {
  return itemPart(
    name,
    { find: `${name} find`, get: `${name} get`, getByKey: `${name} get-by-key`, create: `${name} create`, update: `${name} update` },
    { index, owner },
  );
}

function statusOf(item: Input): string {
  return (item.status as { type: string }).type;
}

const indexPart: Part = {
  name: "index",
  sent: () => {
    const { key, type } = fieldsOf("index create");
    return { key: key as Shape, type: type as Shape };
  },
  changeable: () => ["type"],
  async list(space) {
    const indexes = await space.all("index find", {});
    return indexes.filter((index) => statusOf(index) === "ready");
  },
  async current(space, content) {
    const all = await space.all("index find", {});
    if (content.id !== undefined) {
      const byId = all.find((index) => index.id === content.id && !["failed", "removing"].includes(statusOf(index)));
      if (byId) return byId;
    }
    const named = all.filter(
      (index) => index.key === content.key && !["failed", "removing"].includes(statusOf(index)),
    );
    const same = named.find((index) => !changes({ type: content.type }, index).changed.length);
    if (same) return same;
    const ready = named.filter((index) => statusOf(index) === "ready");
    if (ready.length > 1 || (ready.length === 0 && named.length > 1)) {
      throw new UsageError(`multiple indexes share key "${String(content.key)}"; set "id" to pick one`);
    }
    return ready[0] ?? named[0];
  },
  async create(space, content) {
    return (await space.send("index create", { id: crypto.randomUUID(), ...content })) as Input;
  },
  update(space, content) {
    return space.send("index create", { id: crypto.randomUUID(), ...content });
  },
};

const elementFields = ["id", "layout_id", "key", "type"];

const layoutElementPart: Part = {
  name: "layout-element",
  owner: { part: "layout", field: "layout_id" },
  sent: () => Object.fromEntries(elementFields.map((name) => [name, "any"])),
  changeable: () => ["key", "type"],
  list: (space, scope) => space.all("layout element find", scope),
  async current(space, { id, key, layout_id }) {
    if (key !== undefined) {
      const found = await space.read("layout element get-by-key", { layout_id, key });
      if (found || id === undefined) return found;
    }
    if (id === undefined) throw new UsageError('needs a "key" or an "id", so that applying it again finds the same item');
    const elements = await space.all("layout element find", { layout_id });
    return elements.find((element) => element.id === id);
  },
  async create(space, { layout_id, ...content }) {
    const element = { id: crypto.randomUUID(), ...content };
    await space.send("layout element save", { layout_id, changes: [{ action: "create", ...element }] });
    return { layout_id, ...element };
  },
  update(space, { layout_id, ...content }, { id, key, type, updated_at }) {
    const change = { action: "update", key, type, ...content, id, expected_updated_at: updated_at };
    return space.send("layout element save", { layout_id, changes: [change] });
  },
};

function paymentOptionAsSent(option: Input): Input {
  const raw = option.type as Input;
  if (raw.type === "stripe" || raw.type === "monri") {
    const { type, provider_id, saved_card_terms = null } = raw;
    return {
      ...option,
      type,
      saved_card_terms,
      pays_within: null,
      ...(provider_id ? { provider_id } : {}),
    };
  }
  if (raw.type === "manual_prepaid") {
    return { ...option, saved_card_terms: null, pays_within: raw.pays_within ?? null };
  }
  return { ...option, saved_card_terms: null, pays_within: null };
}

function collectionAsSent(collection: Input): Input {
  if (!Array.isArray(collection.fields)) return collection;
  return {
    ...collection,
    fields: collection.fields.map((field) => {
      if (!field || typeof field !== "object" || Array.isArray(field)) return field;
      const { id, parent, key, label, type } = field as Input;
      return { id, parent, key, label, type };
    }),
  };
}

function locationAsSent(location: Input): Input {
  if (!location.address || typeof location.address !== "object" || Array.isArray(location.address)) return location;
  return {
    ...location,
    address: toPostalAddressInput(location.address as Parameters<typeof toPostalAddressInput>[0]) as unknown as Input,
  };
}

function experimentAsSent(experiment: Input): Input {
  const variants = experiment.variants as { key: string; basis_points: number }[];
  return { ...experiment, variants: Object.fromEntries(variants.map(({ key, basis_points }) => [key, basis_points])) };
}

function automationNodeNextAsSent(next: unknown, nodeKeyById: Map<string, string>): unknown {
  if (!next || typeof next !== "object" || Array.isArray(next)) return next;
  const candidate = next as Input;
  if (candidate.type === "node" && typeof candidate.automation_node_id === "string") {
    return { type: "node", node_key: nodeKeyById.get(candidate.automation_node_id) ?? candidate.automation_node_id };
  }
  return next;
}

function automationAsSent(automation: Input): Input {
  const status = automation.status;
  const normalizedStatus =
    status && typeof status === "object" && !Array.isArray(status) && typeof (status as Input).type === "string"
      ? (status as Input).type
      : status;
  const rawNodes = Array.isArray(automation.nodes) ? (automation.nodes as Input[]) : [];
  const nodeKeyById = new Map<string, string>();
  for (const node of rawNodes) {
    if (typeof node.id === "string" && typeof node.key === "string") nodeKeyById.set(node.id, node.key);
  }
  const nodes = Array.isArray(automation.nodes)
    ? rawNodes.map((node) => {
        const type = node.type && typeof node.type === "object" && !Array.isArray(node.type) ? { ...(node.type as Input) } : node.type;
        if (type && typeof type === "object" && !Array.isArray(type)) {
          const typeInput = type as Input;
          if (typeof typeInput.next_node_id === "string") {
            typeInput.node_key = nodeKeyById.get(typeInput.next_node_id) ?? typeInput.next_node_id;
            delete typeInput.next_node_id;
          }
          for (const branch of ["next", "matched", "timed_out", "yes", "no", "open", "closed", "on_success", "on_failure"]) {
            if (branch in typeInput) typeInput[branch] = automationNodeNextAsSent(typeInput[branch], nodeKeyById);
          }
        }
        return { key: node.key, type };
      })
    : automation.nodes;
  return {
    ...automation,
    status: normalizedStatus,
    nodes,
  };
}

export const parts: Part[] = [
  indexPart,
  itemPart(
    "collection",
    {
      find: "collection find",
      get: "collection get",
      getByKey: "collection get-by-key",
      create: "collection create",
      update: "collection update",
    },
    { index: "collections", asSent: collectionAsSent },
  ),
  keyed("tax-category", "tax_categories"),
  itemPart(
    "payment-option",
    {
      find: "payment-option find",
      get: "payment-option get",
      getByKey: "payment-option get-by-key",
      create: "payment-option create",
      createByType: { stripe: "payment-option create-stripe", monri: "payment-option create-monri" },
      update: "payment-option update",
    },
    { index: "payment_options", asSent: paymentOptionAsSent },
  ),
  keyed("market", "markets"),
  keyed("sales-channel", "sales_channels"),
  keyed("zone", "zones", { part: "market", field: "market_id" }),
  itemPart(
    "location",
    {
      find: "location find",
      get: "location get",
      getByKey: "location get-by-key",
      create: "location create",
      update: "location update",
    },
    { index: "locations", asSent: locationAsSent },
  ),
  itemPart(
    "fiscal-device",
    {
      find: "fiscal-device find",
      get: "fiscal-device get",
      getByKey: "fiscal-device get-by-key",
      create: "fiscal-device create",
      update: "fiscal-device rename",
    },
    { index: "fiscal_devices", kept: (device) => device.status !== "archived" },
  ),
  keyed("shipping-profile", "shipping_profiles"),
  keyed("shipping-method", "shipping_methods"),
  keyed("inventory-item", "inventory_items"),
  keyed("product", "products"),
  keyed("product-variant", "product_variants", { part: "product", field: "product_id" }),
  keyed("booking-service", "booking_services"),
  keyed("booking-resource", "booking_resources"),
  keyed("booking-offering", "booking_offerings"),
  keyed("access", "access"),
  identified("everyone-access-grant", "everyone_access_grants"),
  keyed("access-offering", "access_offerings"),
  itemPart(
    "access-plan",
    {
      find: "access-offering find-plans",
      get: "access-offering get-plan",
      getByKey: "access-offering get-plan-by-key",
      create: "access-offering create-plan",
      update: "access-offering update-plan",
    },
    { filter: { status: "active" }, owner: { part: "access-offering", field: "access_offering_id" } },
  ),
  keyed("price-list", "price_lists"),
  identified("price"),
  keyed("promotion", "promotions"),
  identified("promotion-code", "promotion_codes"),
  itemPart(
    "experiment",
    {
      find: "experiments find",
      get: "experiments get",
      getByKey: "experiments get-by-key",
      create: "experiments create",
      update: "experiments update",
    },
    { index: "experiments", asSent: experimentAsSent },
  ),
  keyed("inbox", "inboxes"),
  itemPart(
    "automation",
    {
      find: "automation find",
      get: "automation get",
      getByKey: "automation get-by-key",
      create: "automation create",
      update: "automation update",
    },
    { index: "automations", asSent: automationAsSent },
  ),
  keyed("layout", "layouts"),
  layoutElementPart,
  itemPart(
    "collection-record",
    {
      find: "collection-record find",
      get: "collection-record get",
      getByKey: "collection-record get-by-key",
      create: "collection-record create",
      update: "collection-record update",
    },
    { index: "records", owner: { part: "collection", field: "collection_id" } },
  ),
];
