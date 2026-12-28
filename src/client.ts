import { AsyncLocalStorage } from "node:async_hooks";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createArky, type ArkyClient, type ArkySessionStorage, type ChallengeChannel, type ProvedChannel } from "arky-sdk";

const directory = join(homedir(), ".arky");
const lockState = new AsyncLocalStorage<boolean>();
const pauseArray = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(pauseArray, 0, 0, ms);
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tryBreakStaleLock(lockPath: string): boolean {
  try {
    const raw = readFileSync(lockPath, "utf8").trim();
    const pid = Number.parseInt(raw, 10);
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        const ageMs = Date.now() - statSync(lockPath).mtimeMs;
        if (ageMs < 60_000) return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          const ageMs = Date.now() - statSync(lockPath).mtimeMs;
          if (ageMs < 60_000) return false;
        }
      }
    } else {
      const ageMs = Date.now() - statSync(lockPath).mtimeMs;
      if (ageMs < 5_000) return false;
    }
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

function tryAcquireLockFile(lockPath: string): boolean {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    const fd = openSync(lockPath, "wx", 0o600);
    try {
      writeFileSync(fd, `${process.pid}\n`);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  }
}

function releaseLockFile(lockPath: string): void {
  try {
    unlinkSync(lockPath);
  } catch {}
}

export async function withSessionsLock<T>(operation: () => Promise<T>): Promise<T> {
  if (lockState.getStore()) return operation();
  const lockPath = join(directory, "sessions.json.lock");
  const deadline = Date.now() + 30_000;
  while (!tryAcquireLockFile(lockPath)) {
    if (tryBreakStaleLock(lockPath)) continue;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${lockPath}`);
    }
    await sleepAsync(15);
  }
  try {
    return await lockState.run(true, operation);
  } finally {
    releaseLockFile(lockPath);
  }
}

function withSessionsLockSync<T>(operation: () => T): T {
  if (lockState.getStore()) return operation();
  const lockPath = join(directory, "sessions.json.lock");
  const deadline = Date.now() + 30_000;
  while (!tryAcquireLockFile(lockPath)) {
    if (tryBreakStaleLock(lockPath)) continue;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${lockPath}`);
    }
    sleepSync(15);
  }
  try {
    return lockState.run(true, operation);
  } finally {
    releaseLockFile(lockPath);
  }
}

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

function savedValues(name: string, locked = false): ArkySessionStorage {
  const write = (updater: (current: Record<string, string>) => Record<string, string>) => {
    const run = () => writeSaved(name, updater(readSaved(name)));
    if (locked) withSessionsLockSync(run);
    else run();
  };
  return {
    getItem: (key) => readSaved(name)[key] ?? null,
    setItem: (key, value) => write((current) => ({ ...current, [key]: value })),
    removeItem: (key) =>
      write((current) => {
        const { [key]: _removed, ...kept } = current;
        return kept;
      }),
  };
}

export const startedLogins = savedValues("logins.json");

export function persistSignedInChannel(sessionId: string, channel: ChallengeChannel): void {
  const proved: ProvedChannel =
    channel.type === "email"
      ? { type: "email", email: channel.email }
      : { type: "phone", number: channel.number };
  withSessionsLockSync(() => {
    const current = readSaved("sessions.json");
    let changed = false;
    const updated: Record<string, string> = {};
    for (const [key, raw] of Object.entries(current)) {
      try {
        const parsed = JSON.parse(raw) as {
          version?: unknown;
          session?: { type?: unknown; token?: { id?: unknown }; signed_in_with?: unknown };
        };
        if (
          parsed &&
          parsed.version === 10 &&
          parsed.session?.type === "signed_in" &&
          parsed.session.token?.id === sessionId
        ) {
          parsed.session.signed_in_with = proved;
          updated[key] = JSON.stringify(parsed);
          changed = true;
          continue;
        }
      } catch {}
      updated[key] = raw;
    }
    if (changed) writeSaved("sessions.json", updated);
  });
}

export function connect(): ArkyClient {
  const apiUrl = process.env.ARKY_API_URL;
  const apiToken = process.env.ARKY_TOKEN;
  return apiToken
    ? createArky({ apiUrl, apiToken })
    : createArky({
        apiUrl,
        sessionStorage: savedValues("sessions.json", true),
        sessionLock: (_key, operation) => withSessionsLock(operation),
      });
}
