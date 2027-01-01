import type { CodeChannel } from "arky-sdk";
import { connect, persistSignedInChannel, startedLogins, withSessionsLock } from "./client";
import type { Flag } from "./input";
import { UsageError } from "./output";

interface StartedLogin {
  space_id: string;
  session_id: string;
  channel: CodeChannel;
}

const started = "started";

export function flagTexts(flags: Flag[], names: string[]): Record<string, string | undefined> {
  for (const flag of flags) {
    if (!names.includes(flag.name)) throw new UsageError(`There is no --${flag.name}`, { flags: names.map((name) => `--${name}`) });
  }
  return Object.fromEntries(flags.map((flag) => [flag.name, flag.text]));
}

function startedLogin(): StartedLogin {
  const saved = startedLogins.getItem(started);
  if (!saved) {
    throw new UsageError("Ask for a code first: arky login --space-id <space_id> (--email <email> | --phone <phone>)");
  }
  return JSON.parse(saved) as StartedLogin;
}

export async function login(flags: Flag[]): Promise<unknown> {
  if (process.env.ARKY_API_TOKEN) throw new UsageError("ARKY_API_TOKEN is set, so every command already uses that API token");
  const given = flagTexts(flags, ["space-id", "email", "phone", "language", "code", "pin"]);
  const client = connect();
  if (given.code) {
    const { space_id, session_id, channel } = startedLogin();
    return withSessionsLock(async () => {
      const step = await client.auth.verify({ space_id, session_id, code: given.code! });
      if (step.type === "pin_needed") return { pin_needed: step.pin.type, next: "arky login --pin <pin>" };
      startedLogins.removeItem(started);
      persistSignedInChannel(session_id, channel);
      return { signed_in: await client.me.getMe() };
    });
  }
  if (given.pin) {
    const { space_id, session_id, channel } = startedLogin();
    return withSessionsLock(async () => {
      await client.auth.enterPin({ space_id, session_id, pin: given.pin! });
      startedLogins.removeItem(started);
      persistSignedInChannel(session_id, channel);
      return { signed_in: await client.me.getMe() };
    });
  }
  const space_id = given["space-id"];
  const email = given.email;
  const phone = given.phone;
  if (!space_id || (!email && !phone)) throw new UsageError("Missing --space-id and --email or --phone");
  if (email && phone) throw new UsageError("Pass either --email or --phone, never both");
  const language = given.language ?? "en";
  const channel: CodeChannel = email
    ? { type: "email", email, language }
    : { type: "phone", number: phone as string, language };
  const session_id = crypto.randomUUID();
  const sent = await client.auth.requestCode({
    space_id,
    session_id,
    channel,
    sms_only: false,
  });
  startedLogins.setItem(started, JSON.stringify({ space_id, session_id, channel } satisfies StartedLogin));
  return {
    code_sent_to: email ?? phone,
    channel: channel.type,
    code_expires_at: sent.code_expires_at,
    next: "arky login --code <code>",
  };
}
