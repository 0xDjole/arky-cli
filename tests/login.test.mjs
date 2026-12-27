import assert from "node:assert/strict";
import { statSync } from "node:fs";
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
