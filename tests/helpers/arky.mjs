import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const bin = resolve(import.meta.dirname, "../../dist/arky.js");

export const spaceId = "11111111-1111-4111-8111-111111111111";

export function emptyDirectory() {
  return mkdtempSync(join(tmpdir(), "arky-cli-"));
}

export async function startServer(answer) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("latin1");
    const isJson = request.headers["content-type"]?.includes("application/json");
    const seen = {
      method: request.method,
      path: request.url,
      token: request.headers.authorization,
      headers: request.headers,
      body: isJson && text ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : text,
    };
    requests.push(seen);
    const { status = 200, body = null } = await answer(seen);
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((closed) => server.close(closed)),
  };
}

export function arky(words, { url, token = "agent-token", input, home = emptyDirectory(), cwd = home } = {}) {
  return new Promise((finish, reject) => {
    const environment = { PATH: process.env.PATH, HOME: home };
    if (url) environment.ARKY_API_URL = url;
    if (token) environment.ARKY_API_TOKEN = token;
    const child = spawn(process.execPath, [bin, ...words], { cwd, env: environment });
    const out = [];
    const errors = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => errors.push(chunk));
    child.on("error", reject);
    child.on("close", (status) => {
      const output = Buffer.concat(out).toString("utf8");
      const failure = Buffer.concat(errors).toString("utf8");
      finish({ status, answer: output ? JSON.parse(output) : undefined, error: failure ? JSON.parse(failure) : undefined });
    });
    child.stdin.end(input ?? "");
  });
}
