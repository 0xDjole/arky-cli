import { ArkyApiError, ArkyError } from "arky-sdk";

export class UsageError extends Error {
  constructor(
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

function isPlain(value: unknown): boolean {
  return typeof value !== "object" || value === null;
}

function pretty(value: unknown, indent = ""): string {
  const line = JSON.stringify(value) ?? "null";
  if (isPlain(value) || line.length + indent.length <= 100) return line;
  if (Array.isArray(value) && value.every(isPlain)) return line;
  const next = `${indent}  `;
  if (Array.isArray(value)) return `[\n${value.map((item) => `${next}${pretty(item, next)}`).join(",\n")}\n${indent}]`;
  const entries = Object.entries(value as object).filter(([, item]) => JSON.stringify(item) !== undefined);
  return `{\n${entries.map(([key, item]) => `${next}${JSON.stringify(key)}: ${pretty(item, next)}`).join(",\n")}\n${indent}}`;
}

export function print(value: unknown): void {
  process.stdout.write(`${pretty(value ?? null)}\n`);
}

export function describeFailure(error: unknown): Record<string, unknown> {
  if (error instanceof UsageError) return { code: "usage", message: error.message, ...error.details };
  if (error instanceof ArkyApiError) {
    return {
      code: error.code,
      message: error.message,
      status: error.statusCode,
      ...(error.validationErrors?.length ? { validation_errors: error.validationErrors } : {}),
    };
  }
  if (error instanceof ArkyError) return { code: error.code, message: error.message };
  if (error instanceof TypeError && error.message !== "fetch failed") return { code: "usage", message: error.message };
  return { code: "failed", message: error instanceof Error ? error.message : String(error) };
}

export function fail(error: unknown, extra: Record<string, unknown> = {}): never {
  const failure = describeFailure(error);
  process.stderr.write(`${pretty({ error: failure, ...extra })}\n`);
  process.exit(failure.code === "usage" ? 2 : 1);
}
