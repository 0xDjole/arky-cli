import { commands, models } from "./generated/sdk";

export type Value = string | number | boolean;

export interface Fields {
  fields: Record<string, Shape>;
  optional?: string[];
}

export type Shape =
  | "string"
  | "number"
  | "boolean"
  | "null"
  | "any"
  | "nothing"
  | "file"
  | "function"
  | { model: string }
  | { values: Value[] }
  | { list: Shape }
  | { map: Shape }
  | Fields
  | { cases: Shape[] };

export interface Command {
  words: string[];
  path: string[];
  input: Shape;
  positions?: string[];
  answer: Shape;
}

export interface Sdk {
  commands: Command[];
  models: Record<string, Shape>;
}

export type Inner = Exclude<Shape, { model: string }>;

export function inner(shape: Shape): Inner {
  let current = shape;
  while (typeof current === "object" && "model" in current) current = models[current.model] ?? "any";
  return current;
}

export function inputs(shape: Shape): Fields[] {
  const found = inner(shape);
  if (typeof found === "string") return [];
  if ("fields" in found) return [found];
  if ("cases" in found) return found.cases.flatMap(inputs);
  return [];
}

export function requiredFields({ fields, optional = [] }: Fields): string[] {
  return Object.keys(fields).filter((name) => !optional.includes(name));
}

export function commandNamed(words: string): Command {
  const command = commands.find((known) => known.words.join(" ") === words);
  if (!command) throw new Error(`arky-sdk has no call for "${words}"`);
  return command;
}

export function show(shape: Shape): unknown {
  if (shape === "null") return null;
  if (typeof shape === "string") return `<${shape}>`;
  if ("model" in shape) return `<${shape.model}>`;
  if ("values" in shape) return { one_of: shape.values };
  if ("list" in shape) return [show(shape.list)];
  if ("map" in shape) return { "<key>": show(shape.map) };
  if ("fields" in shape) {
    const { fields, optional = [] } = shape;
    return Object.fromEntries(
      Object.entries(fields).map(([name, field]) => [optional.includes(name) ? `${name}?` : name, show(field)]),
    );
  }
  return {
    one_of: shape.cases.flatMap((one) => (typeof one === "object" && "values" in one ? one.values : [show(one)])),
  };
}

export function usedModels(shape: Shape, found: Record<string, unknown> = {}): Record<string, unknown> {
  if (typeof shape === "string" || "values" in shape) return found;
  if ("model" in shape) {
    const model = models[shape.model];
    if (model === undefined || shape.model in found) return found;
    found[shape.model] = show(model);
    return usedModels(model, found);
  }
  if ("list" in shape) return usedModels(shape.list, found);
  if ("map" in shape) return usedModels(shape.map, found);
  const parts = "fields" in shape ? Object.values(shape.fields) : shape.cases;
  for (const part of parts) usedModels(part, found);
  return found;
}

const exampleId = "3f0c1c52-7a0e-4a55-9c3e-0d4b6a1f2e77";
const exampleTexts: Record<string, string> = {
  id: exampleId,
  ids: exampleId,
  email: "ana@example.com",
  key: "main",
  timezone: "Europe/Sarajevo",
  language: "en",
  locale: "en",
  country: "ba",
  countries: "ba",
  number: "+38761000000",
  url: "https://example.com",
  code: "123456",
};

function exampleText(name: string): string {
  const known = exampleTexts[name];
  if (known) return known;
  return /_ids?$/.test(name) ? exampleId : "text";
}

export function example(shape: Shape, name: string, open: string[] = []): unknown {
  if (shape === "string") return exampleText(name);
  if (shape === "number") return 1;
  if (shape === "boolean") return true;
  if (shape === "file") return "photo.png";
  if (typeof shape === "string") return null;
  if ("model" in shape) {
    if (shape.model === "EpochMilliseconds") return 1798790400000;
    if (open.includes(shape.model)) return null;
    return example(models[shape.model] ?? "any", name, [...open, shape.model]);
  }
  if ("values" in shape) return shape.values[0];
  if ("list" in shape) {
    const item = example(shape.list, name, open);
    return item === null ? [] : [item];
  }
  if ("map" in shape) return { en: example(shape.map, name, open) };
  if ("fields" in shape) {
    return Object.fromEntries(requiredFields(shape).map((field) => [field, example(shape.fields[field] ?? "any", field, open)]));
  }
  const first = shape.cases.find((one) => one !== "null" && example(one, name, open) !== null);
  return first === undefined ? null : example(first, name, open);
}
