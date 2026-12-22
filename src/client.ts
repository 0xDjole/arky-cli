import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createArky, type ArkyClient, type ArkySessionStorage } from "arky-sdk";

const directory = join(homedir(), ".arky");

function readSaved(name: string): Record<string, string> {
  const file = join(directory, name);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, string>) : {};
}

function writeSaved(name: string, values: Record<string, string>): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const next = join(directory, `${name}.${process.pid}`);
  writeFileSync(next, JSON.stringify(values), { mode: 0o600 });
  chmodSync(next, 0o600);
  renameSync(next, join(directory, name));
}

function savedValues(name: string): ArkySessionStorage {
  return {
    getItem: (key) => readSaved(name)[key] ?? null,
    setItem: (key, value) => writeSaved(name, { ...readSaved(name), [key]: value }),
    removeItem: (key) => {
      const { [key]: _removed, ...kept } = readSaved(name);
      writeSaved(name, kept);
    },
  };
}

export const startedLogins = savedValues("logins.json");

export function connect(): ArkyClient {
  const apiUrl = process.env.ARKY_API_URL;
  const apiToken = process.env.ARKY_TOKEN;
  return apiToken ? createArky({ apiUrl, apiToken }) : createArky({ apiUrl, sessionStorage: savedValues("sessions.json") });
}
