import { ArkyApiError, type ArkyClient } from "arky-sdk";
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
      const page = (await this.send(words, { ...input, limit: 100, ...(cursor ? { cursor } : {}) })) as Input;
      items.push(...(page.items as Input[]));
      cursor = page.cursor;
    } while (cursor);
    return items;
  }

  async listIndex(target: string, scope: Input): Promise<string | undefined> {
    const available = (await this.send("index available", { target, ...scope })) as { key: string; type: string }[];
    return available.find(({ type }) => !type.endsWith("_lookup"))?.key;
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
  update: string;
}

function itemPart(name: string, calls: ItemCalls, listed: { index?: string; filter?: Input; owner?: Part["owner"] }): Part {
  const { index, filter, owner } = listed;
  const { getByKey } = calls;
  return {
    name,
    owner,
    index,
    sent: () => fieldsOf(calls.create, calls.update),
    changeable: () => Object.keys(fieldsOf(calls.update)),
    list: (space, scope) => space.all(calls.find, { ...scope, ...filter }),
    async current(space, content) {
      if (getByKey && content.key !== undefined) {
        const found = await space.read(getByKey, taken(getByKey, content));
        if (found || content.id === undefined) return found;
      }
      if (content.id === undefined) throw new UsageError('needs an "id", so that applying it again finds the same item');
      return space.read(calls.get, taken(calls.get, content));
    },
    async create(space, content) {
      return (await space.send(calls.create, { id: crypto.randomUUID(), ...taken(calls.create, content) })) as Input;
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
    const named = (await space.all("index find", {})).filter(
      (index) => index.key === content.key && !["failed", "removing"].includes(statusOf(index)),
    );
    const same = named.find((index) => !changes({ type: content.type }, index).changed.length);
    return same ?? named.find((index) => statusOf(index) === "ready") ?? named[0];
  },
  async create(space, content) {
    return (await space.send("index create", { id: crypto.randomUUID(), ...content })) as Input;
  },
  update(space, content, current) {
    const replaces = { type: "replaces", index_id: current.id };
    return space.send("index create", { id: crypto.randomUUID(), ...content, replaces });
  },
};

const elementFields = ["id", "layout_id", "key", "type", "links"];

const layoutElementPart: Part = {
  name: "layout-element",
  owner: { part: "layout", field: "layout_id" },
  sent: () => Object.fromEntries(elementFields.map((name) => [name, "any"])),
  changeable: () => ["key", "type", "links"],
  list: (space, scope) => space.all("layout element find", scope),
  async current(space, content) {
    if (content.id === undefined) throw new UsageError('needs an "id", so that applying it again finds the same item');
    const elements = await space.all("layout element find", { layout_id: content.layout_id });
    return elements.find(({ id }) => id === content.id);
  },
  async create(space, { layout_id, ...content }) {
    await space.send("layout element save", { layout_id, changes: [{ action: "create", ...content }] });
    return { layout_id, ...content };
  },
  update(space, { layout_id, ...content }, current) {
    const change = { action: "update", id: current.id, key: current.key, type: current.type, links: current.links, ...content };
    return space.send("layout element save", { layout_id, changes: [{ ...change, expected_updated_at: current.updated_at }] });
  },
};

export const parts: Part[] = [
  indexPart,
  keyed("collection", "collections"),
  keyed("tax-category", "tax_categories"),
  keyed("payment-option", "payment_options"),
  keyed("market", "markets"),
  keyed("sales-channel", "sales_channels"),
  keyed("zone", "zones", { part: "market", field: "market_id" }),
  keyed("location", "locations"),
  keyed("shipping-profile", "shipping_profiles"),
  keyed("shipping-method", "shipping_methods"),
  keyed("inventory-item", "inventory_items"),
  keyed("product", "products"),
  identified("product-variant", "product_variants", { part: "product", field: "product_id" }),
  keyed("booking-service", "booking_services"),
  keyed("booking-resource", "booking_resources"),
  keyed("booking-offering", "booking_offerings"),
  keyed("access", "access"),
  identified("default-access-grant", "default_access_grants"),
  keyed("access-offering", "access_offerings"),
  itemPart(
    "access-plan",
    {
      find: "access-offering find-plans",
      get: "access-offering get-plan",
      create: "access-offering create-plan",
      update: "access-offering update-plan",
    },
    { filter: { status: "active" }, owner: { part: "access-offering", field: "offering_id" } },
  ),
  identified("price"),
  keyed("promotion", "promotions"),
  identified("promotion-code", "promotion_codes"),
  identified("inbox", "inboxes"),
  identified("message-rule", "message_rules"),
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
