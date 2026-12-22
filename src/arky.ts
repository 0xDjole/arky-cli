import { call } from "./call";
import { connect } from "./client";
import { commandHelp, commandsUnder, describe, groupHelp, isOwnCommand, ownHelp } from "./help";
import { buildInput, readFlags } from "./input";
import { login } from "./login";
import { fail, print, UsageError } from "./output";
import { apply, ApplyError, pull } from "./setup";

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
  return call(connect(), command, buildInput(command.input, readFlags(flagWords)));
}

run(process.argv.slice(2)).then(print, (error: unknown) => {
  if (error instanceof ApplyError) fail(error.reason, { file: error.file, applied: error.applied });
  fail(error);
});
