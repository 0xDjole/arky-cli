import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

const serverDirectory = resolve(process.env.ARKY_SERVER_DIR ?? resolve(import.meta.dirname, "../../../server"));

export async function startArky() {
  const host = spawn("cargo", ["arky", "test", "serve"], { cwd: serverDirectory, stdio: ["pipe", "pipe", "inherit"] });
  const closed = new Promise((done) => host.on("close", done));
  const path = await new Promise((found, reject) => {
    createInterface({ input: host.stdout }).on("line", (line) => {
      if (line.startsWith("ARKY_TEST_CONTRACT=")) found(line.slice("ARKY_TEST_CONTRACT=".length));
    });
    host.on("error", reject);
    host.on("close", (code) => reject(new Error(`The test server stopped (${code})`)));
  });
  const settings = Object.fromEntries(
    readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  return {
    settings,
    close: async () => {
      host.stdin.end();
      await closed;
    },
  };
}

export async function emailCode({ settings, email, after = 0 }) {
  const url = new URL("/v1/simulator/resend/__control/state", settings.TEST_API_URL);
  url.searchParams.set("account", settings.ARKY_NETWORK_SPACE_RESEND_ACCOUNT);
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const { sent } = await (await fetch(url)).json();
    const mails = sent.filter(({ to }) => to.includes(email)).slice(after);
    const code = mails.at(-1)?.text?.match(/\b\d{6}\b/)?.[0];
    if (code) return code;
    await new Promise((wake) => setTimeout(wake, 250));
  }
  throw new Error(`No sign-in code reached ${email}`);
}
