import { commands, models } from "./generated/sdk";
import { kebab } from "./input";
import { UsageError } from "./output";
import { example, inputs, requiredFields, show, usedModels, type Command, type Fields, type Shape } from "./shapes";

const ownCommands = {
  describe: {
    command: "arky describe <model>",
    does: "Shows a model and every model it uses. Without a model it lists them all.",
  },
  login: {
    command: "arky login",
    does: "Signs a person in with an email or phone code, in two or three calls.",
    calls: [
      "arky login --space-id <space_id> --email ana@example.com [--language en]",
      "arky login --space-id <space_id> --phone +38761111222 [--language bs]",
      "arky login --code 123456",
      "arky login --pin 1234",
    ],
  },
  pull: {
    command: "arky pull --space-id <space_id>",
    does: "Saves the space's setup as JSON files, one for each item.",
    flags: {
      "--directory": "Where the files go. Default: arky",
      "--records": "The keys of the collections whose records are saved too, with commas between them. Default: none",
    },
  },
  apply: {
    command: "arky apply --space-id <space_id>",
    does: "Sends new and changed files to the space. Files that already match change nothing. Nothing is ever deleted.",
    flags: {
      "--directory": "Where the files are. Default: arky",
      "--dry-run": "Only lists what would change",
    },
  },
};

export type OwnCommand = keyof typeof ownCommands;

export function isOwnCommand(word: string | undefined): word is OwnCommand {
  return word !== undefined && Object.hasOwn(ownCommands, word);
}

export function ownHelp(name: OwnCommand): unknown {
  return ownCommands[name];
}

export function commandsUnder(words: string[]): Command[] {
  return commands.filter((command) => words.every((word, position) => command.words[position] === word));
}

export function groupHelp(words: string[]): unknown {
  const groups: Record<string, string[]> = {};
  for (const command of commandsUnder(words)) {
    const group = command.words.slice(0, -1).join(" ") || "arky";
    (groups[group] ??= []).push(command.words.at(-1) as string);
  }
  if (words.length) return { commands: groups, help: `arky ${words.join(" ")} <command> --help` };
  return {
    usage: "arky <command> [--field value] [--input file.json]",
    environment: {
      ARKY_API_TOKEN: "API token. Without it the saved login is used",
      ARKY_API_URL: "Another Arky server, for example http://127.0.0.1:8000",
    },
    own_commands: Object.fromEntries(Object.entries(ownCommands).map(([name, { does }]) => [name, does])),
    commands: groups,
    help: "arky <command> --help",
  };
}

function fieldsHelp(choice: Fields): Record<string, unknown> {
  const required = requiredFields(choice);
  return Object.fromEntries(
    Object.entries(choice.fields).map(([name, shape]) => [
      name,
      { flag: `--${kebab(name)}`, required: required.includes(name), type: show(shape), example: example(shape, name) },
    ]),
  );
}

export function commandHelp(command: Command): unknown {
  const choices = inputs(command.input);
  const [first] = choices;
  const words = `arky ${command.words.join(" ")}`;
  return {
    command: words,
    sdk: command.path.join("."),
    fields: choices.length > 1 ? { one_of: choices.map(fieldsHelp) } : fieldsHelp(first ?? { fields: {} }),
    models: usedModels(command.input),
    example: { command: `${words} --input input.json`, input: example(first ?? { fields: {} }, "input") },
    answer: show(command.answer),
  };
}

export function describe(name: string | undefined): unknown {
  if (!name) return { models: Object.keys(models).filter((model) => !model.includes("<")).sort() };
  const wanted = name.replaceAll(/[-_]/g, "").toLowerCase();
  const found = Object.keys(models).find((model) => model.toLowerCase() === wanted);
  if (!found) {
    const near = Object.keys(models).filter((model) => model.toLowerCase().includes(wanted));
    throw new UsageError(`arky-sdk has no model ${name}`, { near: near.slice(0, 20) });
  }
  return usedModels({ model: found } satisfies Shape);
}
