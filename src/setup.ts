import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ArkyApiError, type ArkyClient } from "arky-sdk";
import { accepted, CannotSave, changes } from "./compare";
import { call } from "./call";
import { connect } from "./client";
import { readJsonFile, type Flag, type Input } from "./input";
import { flagTexts } from "./login";
import { describeFailure, UsageError } from "./output";
import { commandNamed, inputs, type Shape } from "./shapes";

interface Part {
  name: string;
  find: string;
  get: string;
  getByKey?: string;
  create: string;
  update: string;
  index?: string;
  parent?: { part: string; field: string; find?: Input };
}

const parts: Part[] = [
  keyed("collection", "collections"),
  keyed("tax-category", "tax_categories"),
  keyed("payment-option", "payment_options"),
  keyed("market", "markets"),
  keyed("sales-channel", "sales_channels"),
  keyed("zone", "zones"),
  keyed("location", "locations"),
  keyed("shipping-profile", "shipping_profiles"),
  keyed("shipping-method", "shipping_methods"),
  keyed("inventory-item", "inventory_items"),
  keyed("product", "products"),
  identified("product-variant", "product_variants"),
  keyed("booking-service", "booking_services"),
  keyed("booking-resource", "booking_resources"),
  keyed("booking-offering", "booking_offerings"),
  keyed("access", "access"),
  identified("default-access-grant", "default_access_grants"),
  keyed("access-offering", "access_offerings"),
  {
    name: "access-plan",
    find: "access-offering find-plans",
    get: "access-offering get-plan",
    create: "access-offering create-plan",
    update: "access-offering update-plan",
    parent: { part: "access-offering", field: "offering_id", find: { status: "active" } },
  },
  identified("price", "prices"),
  keyed("promotion", "promotions"),
  identified("promotion-code", "promotion_codes"),
  identified("inbox", "inboxes"),
  identified("message-rule", "message_rules"),
  keyed("layout", "layouts"),
  {
    name: "collection-record",
    find: "collection-record find",
    get: "collection-record get",
    getByKey: "collection-record get-by-key",
    create: "collection-record create",
    update: "collection-record update",
    index: "records",
    parent: { part: "collection", field: "collection_id" },
  },
];

function identified(name: string, index: string): Part {
  return { name, index, find: `${name} find`, get: `${name} get`, create: `${name} create`, update: `${name} update` };
}

function keyed(name: string, index: string): Part {
  return { ...identified(name, index), getByKey: `${name} get-by-key` };
}

const kept = new Set(["space_id", "expected_updated_at"]);

function fieldsOf(...commands: string[]): Record<string, Shape> {
  const fields: Record<string, Shape> = {};
  for (const words of commands) {
    for (const choice of inputs(commandNamed(words).input)) {
      for (const [name, shape] of Object.entries(choice.fields)) {
        if (kept.has(name)) continue;
        const known = fields[name];
        fields[name] = known === undefined || known === shape ? shape : { cases: [known, shape] };
      }
    }
  }
  return fields;
}

function send(client: ArkyClient, words: string, input: Input): Promise<unknown> {
  return call(client, commandNamed(words), input);
}

async function everyPage(client: ArkyClient, words: string, input: Input): Promise<Input[]> {
  const items: Input[] = [];
  let cursor: unknown;
  do {
    const page = (await send(client, words, { ...input, limit: 100, ...(cursor ? { cursor } : {}) })) as Input;
    items.push(...(page.items as Input[]));
    cursor = page.cursor;
  } while (cursor);
  return items;
}

async function listIndex(client: ArkyClient, space_id: string, target: string, scope: Input): Promise<string | undefined> {
  const available = (await send(client, "index available", { space_id, target, ...scope })) as { key: string; type: string }[];
  return available.find(({ type }) => !type.endsWith("_lookup"))?.key;
}

function fileName(item: Input): string {
  return `${encodeURIComponent(String(item.key ?? item.code ?? item.id))}.json`;
}

export async function pull(flags: Flag[]): Promise<unknown> {
  const given = flagTexts(flags, ["space-id", "directory", "records"]);
  const space_id = given["space-id"];
  if (!space_id) throw new UsageError("Missing --space-id");
  const directory = given.directory ?? "arky";
  const recordKeys = (given.records ?? "").split(",").filter(Boolean);
  const client = connect();
  const found = new Map<string, Input[]>();
  const written = new Set<string>();
  const saved: Record<string, number> = {};
  const skipped: Input[] = [];
  const unlisted: Input[] = [];
  for (const part of parts) {
    const owners = part.parent ? (found.get(part.parent.part) ?? []) : [undefined];
    for (const owner of owners) {
      if (part.name === "collection-record" && !recordKeys.includes(String(owner?.key))) continue;
      const scope = owner && part.parent ? { [part.parent.field]: owner.id } : {};
      const index = part.index ? await listIndex(client, space_id, part.index, scope) : undefined;
      if (part.index && !index) {
        unlisted.push({ part: part.name, index_target: part.index, ...(owner ? { of: owner.key } : {}) });
        continue;
      }
      const items = await everyPage(client, part.find, { space_id, ...scope, ...part.parent?.find, ...(index ? { index } : {}) });
      found.set(part.name, [...(found.get(part.name) ?? []), ...items]);
      const fields = fieldsOf(part.create, part.update);
      const folder = join(directory, part.name, ...(owner ? [encodeURIComponent(String(owner.key))] : []));
      for (const item of items) {
        const file = join(folder, fileName(item));
        written.add(file);
        try {
          const content: Input = {};
          for (const [name, shape] of Object.entries(fields)) {
            if (item[name] !== undefined) content[name] = accepted(item[name], shape, name);
          }
          mkdirSync(folder, { recursive: true });
          writeFileSync(file, `${JSON.stringify(content, null, 2)}\n`);
          saved[part.name] = (saved[part.name] ?? 0) + 1;
        } catch (error) {
          if (!(error instanceof CannotSave)) throw error;
          skipped.push({ part: part.name, item: item.key ?? item.id, field: error.field });
        }
      }
    }
  }
  const unknown = recordKeys.filter((key) => !(found.get("collection") ?? []).some((collection) => collection.key === key));
  if (unknown.length) throw new UsageError(`There is no collection ${unknown.join(", ")}`);
  const left = setupFiles(directory).filter(({ file }) => !written.has(file)).map(({ file }) => file);
  return { directory, saved, skipped, unlisted, not_in_space: left };
}

interface SetupFile {
  part: Part;
  file: string;
}

function jsonFiles(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
    .flatMap((entry) => {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) return jsonFiles(path);
      return entry.name.endsWith(".json") ? [path] : [];
    });
}

function setupFiles(directory: string): SetupFile[] {
  return parts.flatMap((part) => jsonFiles(join(directory, part.name)).map((file) => ({ part, file })));
}

interface SetupItem extends SetupFile {
  content: Input;
}

function textsIn(value: unknown, found: Set<string>): Set<string> {
  if (typeof value === "string") found.add(value);
  else if (Array.isArray(value)) for (const item of value) textsIn(item, found);
  else if (typeof value === "object" && value !== null) for (const item of Object.values(value)) textsIn(item, found);
  return found;
}

function idsIn(value: unknown, found: Set<string>): Set<string> {
  if (Array.isArray(value)) for (const item of value) idsIn(item, found);
  else if (typeof value === "object" && value !== null) {
    for (const [name, item] of Object.entries(value)) {
      if (name === "id" && typeof item === "string") found.add(item);
      else idsIn(item, found);
    }
  }
  return found;
}

function inOrder(items: SetupItem[]): SetupItem[] {
  const owners = new Map<string, SetupItem>();
  for (const item of items) for (const id of idsIn(item.content, new Set())) owners.set(id, item);
  const ordered = new Set<SetupItem>();
  const open = new Set<SetupItem>();
  const place = (item: SetupItem) => {
    if (ordered.has(item) || open.has(item)) return;
    open.add(item);
    for (const text of textsIn(item.content, new Set())) {
      const owner = owners.get(text);
      if (owner && owner !== item) place(owner);
    }
    open.delete(item);
    ordered.add(item);
  };
  items.forEach(place);
  return [...ordered];
}

async function orMissing(read: Promise<unknown>): Promise<Input | undefined> {
  try {
    return (await read) as Input;
  } catch (error) {
    if (error instanceof ArkyApiError && error.statusCode === 404) return undefined;
    throw error;
  }
}

async function currentItem(client: ArkyClient, space_id: string, { part, file, content }: SetupItem): Promise<Input | undefined> {
  const scope = part.parent ? { [part.parent.field]: content[part.parent.field] } : {};
  if (part.getByKey && content.key !== undefined) {
    const byKey = await orMissing(send(client, part.getByKey, { space_id, ...scope, key: content.key }));
    if (byKey) return byKey;
  }
  if (content.id !== undefined) return orMissing(send(client, part.get, { space_id, ...scope, id: content.id }));
  if (part.getByKey && content.key !== undefined) return undefined;
  throw new UsageError(`${file} needs an "id", so that applying it again finds the same item`);
}

function checkFields({ part, file, content }: SetupItem): void {
  const known = Object.keys(fieldsOf(part.create, part.update));
  const unknown = Object.keys(content).filter((name) => !known.includes(name));
  if (unknown.length) throw new UsageError(`${file} has unknown fields: ${unknown.join(", ")}`, { fields: known });
}

function only(content: Input, words: string): Input {
  const fields = fieldsOf(words);
  return Object.fromEntries(Object.entries(content).filter(([name]) => name in fields));
}

function updateInput(space_id: string, item: SetupItem, current: Input): Input {
  const { part, file, content } = item;
  const update = commandNamed(part.update);
  const names = Object.keys(fieldsOf(part.update));
  const input: Input = { space_id, expected_updated_at: current.updated_at };
  for (const name of names) {
    if (name === "id") input.id = current.id;
    else if (content[name] !== undefined) input[name] = content[name];
    else if (current[name] !== undefined) {
      try {
        input[name] = accepted(current[name], fieldsOf(part.update)[name] as Shape, name);
      } catch (error) {
        if (error instanceof CannotSave) throw new UsageError(`${file} needs "${name}": Arky does not show all of it`);
        throw error;
      }
    }
  }
  const takesVersion = inputs(update.input).some(({ fields }) => "expected_updated_at" in fields);
  if (!takesVersion) delete input.expected_updated_at;
  return input;
}

export async function apply(flags: Flag[]): Promise<unknown> {
  const given = flagTexts(flags, ["space-id", "directory", "dry-run"]);
  const dryRun = flags.some(({ name }) => name === "dry-run");
  const space_id = given["space-id"];
  if (!space_id) throw new UsageError("Missing --space-id");
  const directory = given.directory ?? "arky";
  const items = setupFiles(directory).map(({ part, file }): SetupItem => ({ part, file, content: readJsonFile(file) as Input }));
  if (!items.length) throw new UsageError(`There are no setup files in ${directory}`);
  items.forEach(checkFields);
  const client = connect();
  const created: string[] = [];
  const updated: Input[] = [];
  const hidden: Input[] = [];
  let unchanged = 0;
  const report = () => ({ dry_run: dryRun, created, updated, unchanged, hidden });
  for (const item of inOrder(items)) {
    const { part, file, content } = item;
    try {
      let current = await currentItem(client, space_id, item);
      const isNew = current === undefined;
      if (isNew) {
        created.push(file);
        if (dryRun) continue;
        const id = content.id ?? crypto.randomUUID();
        current = (await send(client, part.create, { space_id, ...only(content, part.create), id })) as Input;
      }
      const { id: _id, ...compared } = content;
      const difference = changes(compared, current);
      if (difference.hidden.length) hidden.push({ file, fields: difference.hidden });
      if (!difference.changed.length) {
        if (!isNew) unchanged += 1;
        continue;
      }
      const names = [...new Set(difference.changed.map((path) => path.split(/[.[]/)[0] as string))];
      const fixed = names.filter((name) => !(name in fieldsOf(part.update)));
      if (fixed.length) throw new UsageError(`${file} changes ${fixed.join(", ")}, which stays as it was created`);
      if (!isNew) updated.push({ file, fields: difference.changed });
      if (!dryRun) await send(client, part.update, updateInput(space_id, item, current as Input));
    } catch (error) {
      throw new ApplyError(file, error, report());
    }
  }
  return report();
}

export class ApplyError extends Error {
  constructor(
    readonly file: string,
    readonly reason: unknown,
    readonly applied: unknown,
  ) {
    super(String(describeFailure(reason).message));
  }
}
