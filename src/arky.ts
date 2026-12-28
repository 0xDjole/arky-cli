import type { RequestOptions } from "arky-sdk";
import { call } from "./call";
import { connect } from "./client";
import { commandHelp, commandsUnder, describe, groupHelp, isOwnCommand, ownHelp } from "./help";
import { buildInput, readFlags, type Flag } from "./input";
import { login } from "./login";
import { fail, print, UsageError } from "./output";
import { apply, ApplyError, pull } from "./setup";
import { inputs } from "./shapes";

function extractRequestOptions(flags: Flag[], commandFields: Set<string>): { flags: Flag[]; options?: RequestOptions } {
  const options: RequestOptions = {};
  const remaining: Flag[] = [];
  for (const flag of flags) {
    if (flag.name === "order-token" && !commandFields.has("order_token")) {
      if (!flag.text) throw new UsageError("--order-token needs a value");
      options.order_token = flag.text;
    } else if (flag.name === "headers" && !commandFields.has("headers")) {
      if (!flag.text) throw new UsageError("--headers needs JSON");
      let parsed: unknown;
      try {
        parsed = JSON.parse(flag.text);
      } catch {
        throw new UsageError("--headers takes JSON");
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new UsageError("--headers takes a JSON object");
      }
      options.headers = parsed as Record<string, string>;
    } else {
      remaining.push(flag);
    }
  }
  return { flags: remaining, options: Object.keys(options).length > 0 ? options : undefined };
}

async function run(line: string[]): Promise<unknown> {
  const firstFlag = line.findIndex((word) => word.startsWith("--"));
  const words = firstFlag < 0 ? line : line.slice(0, firstFlag);
  const flagWords = firstFlag < 0 ? [] : line.slice(firstFlag);
  const wantsHelp = flagWords.includes("--help");
  const [first, second] = words;
  if (isOwnCommand(first)) {
    if (wantsHelp) return ownHelp(first);
    if (first === "describe") return describe(second);
    const flags = readFlags(flagWords);
    if (words.length > 1) throw new UsageError(`arky ${first} takes only flags`);
    if (first === "login") return login(flags);
    return first === "pull" ? pull(flags) : apply(flags);
  }
  const under = commandsUnder(words);
  const command = under.find((known) => known.words.length === words.length);
  if (!command) {
    if (under.length && (wantsHelp || !flagWords.length)) return groupHelp(words);
    const near = commandsUnder(words.slice(0, 1)).map((known) => `arky ${known.words.join(" ")}`);
    throw new UsageError(`There is no command "arky ${words.join(" ")}"`, near.length ? { near } : { help: "arky --help" });
  }
  if (wantsHelp) return commandHelp(command);
  const commandFields = new Set(inputs(command.input).flatMap(({ fields }) => Object.keys(fields)));
  const { flags, options } = extractRequestOptions(readFlags(flagWords), commandFields);
  return call(connect(), command, buildInput(command.input, flags), options);
}

run(process.argv.slice(2)).then(print, (error: unknown) => {
  if (error instanceof ApplyError) fail(error.reason, { file: error.file, applied: error.applied });
  fail(error);
});
