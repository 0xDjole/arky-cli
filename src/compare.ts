import type { Input } from "./input";
import { inner, requiredFields, type Shape } from "./shapes";

export class CannotSave extends Error {
  constructor(readonly field: string) {
    super(`${field} cannot be sent back`);
  }
}

function isObject(value: unknown): value is Input {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyType(value: unknown): unknown {
  return isObject(value) && Object.keys(value).length === 1 && typeof value.type === "string" ? value.type : value;
}

function fits(value: unknown, shape: Shape): boolean {
  const found = inner(shape);
  if (found === "any") return true;
  if (found === "null") return value === null;
  if (typeof found === "string") return typeof value === found;
  if ("values" in found) return (found.values as unknown[]).includes(onlyType(value));
  if ("list" in found) return Array.isArray(value);
  if ("map" in found) return isObject(value);
  if ("cases" in found) return found.cases.some((one) => fits(value, one));
  if (!isObject(value)) return false;
  if (requiredFields(found).some((name) => value[name] === undefined)) return false;
  return Object.entries(found.fields).every(([name, field]) => {
    const known = inner(field);
    if (value[name] === undefined || typeof known === "string" || !("values" in known)) return true;
    return (known.values as unknown[]).includes(value[name]);
  });
}

export function accepted(value: unknown, shape: Shape, at: string): unknown {
  const found = inner(shape);
  if (typeof found === "string") return value;
  if ("values" in found) {
    if (!fits(value, found)) throw new CannotSave(at);
    return onlyType(value);
  }
  if ("list" in found) {
    if (!Array.isArray(value)) throw new CannotSave(at);
    return value.map((item, position) => accepted(item, found.list, `${at}[${position}]`));
  }
  if ("cases" in found) {
    const match = found.cases.find((one) => fits(value, one));
    if (match === undefined) throw new CannotSave(at);
    return accepted(value, match, at);
  }
  if (!isObject(value)) throw new CannotSave(at);
  if ("map" in found) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, accepted(item, found.map, `${at}.${key}`)]));
  }
  const missing = requiredFields(found).find((name) => value[name] === undefined);
  if (missing) throw new CannotSave(`${at}.${missing}`);
  return Object.fromEntries(
    Object.entries(found.fields)
      .filter(([name]) => value[name] !== undefined)
      .map(([name, field]) => [name, accepted(value[name], field, `${at}.${name}`)]),
  );
}

export interface Difference {
  changed: string[];
  hidden: string[];
}

function isKeyedArray(value: unknown[], at: string): value is Array<Input & { key: string }> {
  const field = at.split(".").pop() ?? "";
  return (field === "nodes" || field === "steps") && value.every((item) => isObject(item) && typeof item.key === "string");
}

function isRuleArray(value: unknown[], at: string): value is Array<Input & { id: string }> {
  const field = at.split(".").pop() ?? "";
  return field === "rules" && value.every((item) => isObject(item) && typeof item.id === "string");
}

function byKey(items: Array<Input & { key: string }>): Array<Input & { key: string }> {
  return [...items].sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
}

function byId(items: Array<Input & { id: string }>): Array<Input & { id: string }> {
  return [...items].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

export function changes(wanted: unknown, current: unknown, at = "", found: Difference = { changed: [], hidden: [] }): Difference {
  if (isObject(wanted) && isObject(current)) {
    for (const [name, value] of Object.entries(wanted)) {
      const path = at ? `${at}.${name}` : name;
      if (current[name] === undefined && current[`encrypted_${name}`] !== undefined) found.hidden.push(path);
      else changes(value, current[name], path, found);
    }
    return found;
  }
  if (Array.isArray(wanted) && Array.isArray(current) && wanted.length === current.length) {
    const left = isKeyedArray(wanted, at) && isKeyedArray(current, at)
      ? byKey(wanted)
      : isRuleArray(wanted, at) && isRuleArray(current, at)
        ? byId(wanted)
        : wanted;
    const right = isKeyedArray(wanted, at) && isKeyedArray(current, at)
      ? byKey(current)
      : isRuleArray(wanted, at) && isRuleArray(current, at)
        ? byId(current)
        : current;
    left.forEach((value, position) => changes(value, right[position], `${at}[${position}]`, found));
    return found;
  }
  const same = (wanted ?? null) === (current ?? null) || onlyType(current) === wanted;
  if (!same) found.changed.push(at);
  return found;
}
