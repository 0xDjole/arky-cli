import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { arky, emptyDirectory, spaceId, startServer } from "./helpers/arky.mjs";

const identityId = "33333333-3333-4333-8333-333333333333";
const identity = {
  id: identityId,
  space_id: spaceId,
  type: {
    type: "person",
    key: "ana",
    status: { type: "active" },
    channels: [],
    pin: { type: "none" },
    addresses: [],
  },
  created_at: 1766300000000,
  updated_at: 1766300000000,
};

test("a person signs in with an email code and a PIN, and later commands use that login", async () => {
  let session;
  const token = () => ({
    id: session,
    identity_id: identityId,
    access_token: "ana-token",
    refresh_token: "ana-refresh",
    access_expires_at: Date.now() + 3_600_000,
    refresh_expires_at: Date.now() + 86_400_000,
    authenticated_at: Date.now(),
  });
  const server = await startServer(({ path, body }) => {
    if (path.endsWith("/auth/code")) {
      session = body.session_id;
      return { body: { session_id: session, code_expires_at: Date.now() + 600_000 } };
    }
    if (path.endsWith("/auth/verify")) {
      return { body: { type: "pin_needed", session_id: session, pin: { type: "enter" }, expires_at: Date.now() + 600_000 } };
    }
    if (path.endsWith("/auth/pin")) return { body: token() };
    if (path.startsWith("/v1/identities/me")) return { body: identity };
    return { body: { id: spaceId } };
  });
  try {
    const home = emptyDirectory();
    const options = { url: server.url, token: null, home };
    const asked = await arky(["login", "--space-id", spaceId, "--email", "ana@example.com"], options);
    assert.equal(asked.status, 0);
    assert.equal(asked.answer.next, "arky login --code <code>");
    const code = await arky(["login", "--code", "123456"], options);
    assert.deepEqual(code.answer, { pin_needed: "enter", next: "arky login --pin <pin>" });
    const signedIn = await arky(["login", "--pin", "1234"], options);
    assert.equal(signedIn.status, 0, JSON.stringify(signedIn.error));
    assert.equal(signedIn.answer.signed_in.id, identityId);
    assert.equal(statSync(join(home, ".arky", "sessions.json")).mode & 0o777, 0o600);
    await arky(["space", "get", "--id", spaceId], options);
    assert.equal(server.requests.at(-1).token, "Bearer ana-token");
  } finally {
    await server.close();
  }
});

test("a code without a started login says how to start", async () => {
  const { status, error } = await arky(["login", "--code", "123456"], { token: null });
  assert.equal(status, 2);
  assert.match(error.error.message, /arky login --space-id/);
});

test("a person signs in with --phone and persists channel across verify", async () => {
  let session;
  const server = await startServer(({ path, body }) => {
    if (path.endsWith("/auth/code")) {
      session = body.session_id;
      return { body: { session_id: session, code_expires_at: Date.now() + 600_000 } };
    }
    if (path.endsWith("/auth/verify")) {
      return {
        body: {
          type: "signed_in",
          token: {
            id: session,
            identity_id: identityId,
            access_token: "phone-token",
            refresh_token: "phone-refresh",
            access_expires_at: Date.now() + 3_600_000,
            refresh_expires_at: Date.now() + 86_400_000,
            authenticated_at: Date.now(),
          },
        },
      };
    }
    if (path.startsWith("/v1/identities/me")) return { body: identity };
    return { body: { id: spaceId } };
  });
  try {
    const home = emptyDirectory();
    const options = { url: server.url, token: null, home };
    const both = await arky(["login", "--space-id", spaceId, "--email", "a@b.test", "--phone", "+38761111222"], options);
    assert.equal(both.status, 2);

    const asked = await arky(["login", "--space-id", spaceId, "--phone", "+38761111222", "--language", "bs"], options);
    assert.equal(asked.status, 0, JSON.stringify(asked.error));
    assert.equal(asked.answer.channel, "phone");
    assert.deepEqual(server.requests[0].body.channel, { type: "phone", number: "+38761111222", language: "bs" });

    const verified = await arky(["login", "--code", "654321"], options);
    assert.equal(verified.status, 0, JSON.stringify(verified.error));
    assert.equal(verified.answer.signed_in.id, identityId);
    const verifyRequest = server.requests.find((request) => request.path.endsWith("/auth/verify"));
    assert.deepEqual(verifyRequest.body, { session_id: session, code: "654321" });
    const storedSessions = JSON.parse(readFileSync(join(home, ".arky", "sessions.json"), "utf8"));
    const stored = Object.values(storedSessions).map((raw) => JSON.parse(raw)).find((entry) => entry?.session?.type === "signed_in");
    assert.deepEqual(stored.session.signed_in_with, { type: "phone", number: "+38761111222" });

    await arky(["space", "get", "--id", spaceId], options);
    assert.equal(server.requests.at(-1).token, "Bearer phone-token");
  } finally {
    await server.close();
  }
});

test("concurrent CLI calls serialize sessions.json across refresh and write", async () => {
  let session;
  let refreshes = 0;
  const server = await startServer(({ path, body, token }) => {
    if (path.endsWith("/auth/code")) {
      session = body.session_id;
      return { body: { session_id: session, code_expires_at: Date.now() + 600_000 } };
    }
    if (path.endsWith("/auth/verify")) {
      return {
        body: {
          type: "signed_in",
          token: {
            id: session,
            identity_id: identityId,
            access_token: "stale-token",
            refresh_token: "refresh-0",
            access_expires_at: Date.now() + 3_600_000,
            refresh_expires_at: Date.now() + 86_400_000,
            authenticated_at: Date.now(),
          },
        },
      };
    }
    if (path.endsWith("/auth/refresh")) {
      refreshes += 1;
      return new Promise((resolve) =>
        setTimeout(
          () =>
            resolve({
              body: {
                id: session,
                identity_id: identityId,
                access_token: `fresh-token-${refreshes}`,
                refresh_token: `refresh-${refreshes}`,
                access_expires_at: Date.now() + 3_600_000,
                refresh_expires_at: Date.now() + 86_400_000,
                authenticated_at: Date.now(),
              },
            }),
          50,
        ),
      );
    }
    if (path.startsWith("/v1/identities/me")) return { body: identity };
    if (path === `/v1/spaces/${spaceId}` && token === "Bearer stale-token") {
      return { status: 401, body: { status_code: 401, error: "GENERAL.UNAUTHENTICATED", message: "Expired" } };
    }
    return { body: { id: spaceId } };
  });
  try {
    const home = emptyDirectory();
    const options = { url: server.url, token: null, home };
    await arky(["login", "--space-id", spaceId, "--email", "ana@example.com"], options);
    const verified = await arky(["login", "--code", "123456"], options);
    assert.equal(verified.status, 0, JSON.stringify(verified.error));

    const sessionsPath = join(home, ".arky", "sessions.json");
    const saved = JSON.parse(readFileSync(sessionsPath, "utf8"));
    for (const [key, raw] of Object.entries(saved)) {
      const parsed = JSON.parse(raw);
      if (parsed?.session?.token && "access_expires_at" in parsed.session.token) {
        parsed.session.token.access_expires_at = 1;
        saved[key] = JSON.stringify(parsed);
      }
    }
    writeFileSync(sessionsPath, JSON.stringify(saved), { mode: 0o600 });

    const [first, second] = await Promise.all([
      arky(["space", "get", "--id", spaceId], options),
      arky(["space", "get", "--id", spaceId], options),
    ]);
    assert.equal(first.status, 0, JSON.stringify(first.error));
    assert.equal(second.status, 0, JSON.stringify(second.error));
    assert.equal(refreshes, 1);
    const spaceGets = server.requests.filter((request) => request.path === `/v1/spaces/${spaceId}`);
    assert.deepEqual(
      spaceGets.map((request) => request.token),
      ["Bearer stale-token", "Bearer stale-token", "Bearer fresh-token-1", "Bearer fresh-token-1"],
    );
  } finally {
    await server.close();
  }
});
