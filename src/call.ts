import type { ArkyClient } from "arky-sdk";
import type { Input } from "./input";
import { inputs, type Command } from "./shapes";

type Call = (...values: unknown[]) => Promise<unknown>;

export function call(client: ArkyClient, command: Command, input: Input): Promise<unknown> {
  const owner = command.path.slice(0, -1).reduce<unknown>((part, name) => (part as Input)[name], client) as Record<string, Call>;
  const method = command.path.at(-1) as string;
  if (command.positions) return (owner[method] as Call)(...command.positions.map((name) => input[name]));
  const takesInput = inputs(command.input).some(({ fields }) => Object.keys(fields).length > 0);
  return takesInput ? (owner[method] as Call)(input) : (owner[method] as Call)();
}
