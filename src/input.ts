import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { UsageError } from "./output";
import { inner, inputs, requiredFields, type Shape } from "./shapes";

export type Input = Record<string, unknown>;

export interface Flag {
  name: string;
  text?: string;
}

const fileTypes: Record<string, string> = {
  ".avif": "image/avif",
  ".csv": "text/csv",
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".ogg": "audio/ogg",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".wav": "audio/wav",
  ".webm": "video/webm",
  ".webp": "image/webp",
};

export function kebab(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replaceAll("_", "-").toLowerCase();
}

export function readFlags(words: string[]): Flag[] {
  const flags: Flag[] = [];
  for (let position = 0; position < words.length; position += 1) {
    const word = words[position] as string;
    if (!word.startsWith("--")) throw new UsageError(`"${word}" is not a flag; values are given as --name value`);
    const equals = word.indexOf("=");
    if (equals > 0) {
      flags.push({ name: word.slice(2, equals), text: word.slice(equals + 1) });
      continue;
    }
    const next = words[position + 1];
    if (next === undefined || next.startsWith("--")) flags.push({ name: word.slice(2) });
    else {
      flags.push({ name: word.slice(2), text: next });
      position += 1;
    }
  }
  return flags;
}

export function readJsonFile(path: string): unknown {
  const text = readFileSync(path === "-" ? 0 : path, "utf8");
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new UsageError(`${path === "-" ? "The piped input" : path} is not JSON: ${(error as Error).message}`);
  }
}

function parsed(flag: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new UsageError(`${flag} takes JSON`);
  }
}

function takesText(shape: Shape): boolean {
  const found = inner(shape);
  if (found === "string" || found === "file") return true;
  if (typeof found === "string") return false;
  if ("values" in found) return found.values.every((value) => typeof value === "string");
  if ("cases" in found) return found.cases.every((one) => one === "null" || takesText(one));
  return false;
}

function flagValue(flag: string, text: string | undefined, shape: Shape): unknown {
  const found = inner(shape);
  if (text === undefined) {
    if (found === "boolean") return true;
    throw new UsageError(`${flag} needs a value`);
  }
  if (takesText(shape)) return text === "null" && typeof found === "object" ? null : text;
  return parsed(flag, text);
}

function fileFrom(path: unknown): File {
  if (typeof path !== "string") throw new UsageError("A file is given as its path");
  return new File([readFileSync(path)], basename(path), { type: fileTypes[extname(path).toLowerCase()] ?? "" });
}

function withFiles(shape: Shape | undefined, value: unknown): unknown {
  if (shape === undefined) return value;
  const found = inner(shape);
  if (found === "file") return fileFrom(value);
  if (typeof found === "object" && "list" in found && inner(found.list) === "file" && Array.isArray(value)) {
    return value.map(fileFrom);
  }
  return value;
}

export function buildInput(shape: Shape, flags: Flag[]): Input {
  const choices = inputs(shape);
  const known = new Map<string, { name: string; shape: Shape }>();
  for (const { fields } of choices) {
    for (const [name, field] of Object.entries(fields)) known.set(kebab(name), known.get(kebab(name)) ?? { name, shape: field });
  }
  const input: Input = {};
  const file = flags.find((flag) => flag.name === "input");
  if (file) {
    if (!file.text) throw new UsageError("--input needs a file, or - for piped JSON");
    const read = readJsonFile(file.text);
    if (typeof read !== "object" || read === null || Array.isArray(read)) throw new UsageError("--input holds one JSON object");
    Object.assign(input, read);
  }
  for (const flag of flags) {
    if (flag.name === "input") continue;
    const field = known.get(flag.name);
    if (!field) {
      throw new UsageError(`There is no --${flag.name}`, { flags: [...known.keys(), "input"].map((name) => `--${name}`) });
    }
    input[field.name] = flagValue(`--${flag.name}`, flag.text, field.shape);
  }
  const missing = choices.map((choice) => requiredFields(choice).filter((name) => input[name] === undefined));
  if (missing.length && missing.every((names) => names.length)) {
    const fewest = missing.reduce((left, right) => (right.length < left.length ? right : left));
    throw new UsageError(`Missing ${fewest.map((name) => `--${kebab(name)}`).join(", ")}`);
  }
  const fields = Object.assign({}, ...choices.map((choice) => choice.fields)) as Record<string, Shape>;
  return Object.fromEntries(Object.entries(input).map(([name, value]) => [name, withFiles(fields[name], value)]));
}
