import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "./client";
import { CannotSave, changes } from "./compare";
import { readJsonFile, type Flag, type Input } from "./input";
import { flagTexts } from "./login";
import { describeFailure, UsageError } from "./output";
import { parts, savedContent, Space, type Part } from "./parts";

interface SetupItem {
  part: Part;
  file: string;
  content: Input;
}

function fileName(item: Input): string {
  return encodeURIComponent(String(item.key ?? item.code ?? item.id));
}

export async function pull(flags: Flag[]): Promise<unknown> {
  const given = flagTexts(flags, ["space-id", "directory", "records"]);
  if (!given["space-id"]) throw new UsageError("Missing --space-id");
  const directory = given.directory ?? "arky";
  const recordKeys = (given.records ?? "").split(",").filter(Boolean);
  const space = new Space(connect(), given["space-id"]);
  const found = new Map<string, Input[]>();
  const written = new Set<string>();
  const saved: Record<string, number> = {};
  const skipped: Input[] = [];
  const unlisted: Input[] = [];
  for (const part of parts) {
    const records = part.name === "collection-record";
    const shared = part.index && !records ? await space.listIndex(part.index, {}) : undefined;
    if (part.index && !records && !shared) {
      unlisted.push({ part: part.name, index_target: part.index });
      continue;
    }
    const owners = part.owner ? (found.get(part.owner.part) ?? []) : [undefined];
    const ownerNameCounts = new Map<string, number>();
    for (const owner of owners) {
      if (!owner) continue;
      const base = fileName(owner);
      ownerNameCounts.set(base, (ownerNameCounts.get(base) ?? 0) + 1);
    }
    for (const owner of owners) {
      if (records && !recordKeys.includes(String(owner?.key))) continue;
      const scope = owner && part.owner ? { [part.owner.field]: owner.id } : {};
      const index = records ? await space.listIndex("records", scope) : shared;
      if (records && !index) {
        unlisted.push({ part: part.name, index_target: "records", of: owner?.key });
        continue;
      }
      const items = await part.list(space, { ...scope, ...(index ? { index } : {}) });
      found.set(part.name, [...(found.get(part.name) ?? []), ...items]);
      const ownerBase = owner ? fileName(owner) : undefined;
      const ownerFolder = owner && ownerBase ? ((ownerNameCounts.get(ownerBase) ?? 0) > 1 ? `${ownerBase}--${String(owner.id)}` : ownerBase) : undefined;
      const folder = join(directory, part.name, ...(ownerFolder ? [ownerFolder] : []));
      const itemNameCounts = new Map<string, number>();
      for (const item of items) {
        const base = fileName(item);
        itemNameCounts.set(base, (itemNameCounts.get(base) ?? 0) + 1);
      }
      for (const item of items) {
        const base = fileName(item);
        const itemFileName = (itemNameCounts.get(base) ?? 0) > 1 ? `${base}--${String(item.id)}` : base;
        const file = join(folder, `${itemFileName}.json`);
        written.add(file);
        try {
          const content = savedContent(part, item);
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
  const left = parts.flatMap((part) => jsonFiles(join(directory, part.name))).filter((file) => !written.has(file));
  const notPulled = ["files", "space_settings", "companies", "team"];
  return { directory, saved, skipped, unlisted, not_in_space: left, not_pulled: notPulled };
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

function readSetup(directory: string): SetupItem[] {
  return parts.flatMap((part) =>
    jsonFiles(join(directory, part.name)).map((file) => {
      const content = readJsonFile(file);
      if (typeof content !== "object" || content === null || Array.isArray(content)) throw new UsageError(`${file} holds one JSON object`);
      const known = Object.keys(part.sent());
      const unknown = Object.keys(content).filter((name) => !known.includes(name));
      if (unknown.length) throw new UsageError(`${file} has unknown fields: ${unknown.join(", ")}`, { fields: known });
      return { part, file, content: content as Input };
    }),
  );
}

function textsIn(value: unknown, found: Set<string>): Set<string> {
  if (typeof value === "string") found.add(value);
  else if (typeof value === "object" && value !== null) for (const item of Object.values(value)) textsIn(item, found);
  return found;
}

function idsIn(value: unknown, found: Set<string>): Set<string> {
  if (typeof value !== "object" || value === null) return found;
  for (const [name, item] of Object.entries(value)) {
    if (name === "id" && typeof item === "string") found.add(item);
    else idsIn(item, found);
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
      if (owner) place(owner);
    }
    ordered.add(item);
  };
  items.forEach(place);
  return [...ordered];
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

export async function apply(flags: Flag[]): Promise<unknown> {
  const given = flagTexts(flags, ["space-id", "directory", "dry-run"]);
  if (!given["space-id"]) throw new UsageError("Missing --space-id");
  const dryRun = flags.some(({ name }) => name === "dry-run");
  const directory = given.directory ?? "arky";
  const items = readSetup(directory);
  if (!items.length) throw new UsageError(`There are no setup files in ${directory}`);
  const space = new Space(connect(), given["space-id"]);
  const created: string[] = [];
  const updated: Input[] = [];
  const hidden: Input[] = [];
  let unchanged = 0;
  const report = () => ({ dry_run: dryRun, created, updated, unchanged, hidden });
  for (const { part, file, content } of inOrder(items)) {
    try {
      const known = await part.current(space, content);
      if (!known && dryRun) {
        created.push(file);
        continue;
      }
      const current = known ?? (await part.create(space, content));
      if (!known) created.push(file);
      const { id: _id, ...compared } = content;
      const difference = changes(compared, current);
      if (difference.hidden.length) hidden.push({ file, fields: difference.hidden });
      if (!difference.changed.length) {
        if (known) unchanged += 1;
        continue;
      }
      const changeable = part.changeable();
      const fixed = [...new Set(difference.changed.map((path) => path.split(/[.[]/)[0] as string))].filter((name) => !changeable.includes(name));
      if (fixed.length) throw new UsageError(`${fixed.join(", ")} cannot change after the item was created`);
      if (!dryRun) await part.update(space, content, current);
      if (known) updated.push({ file, fields: difference.changed });
    } catch (error) {
      throw new ApplyError(file, error, report());
    }
  }
  return report();
}
