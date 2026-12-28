import type { ArkyClient, RequestOptions } from "arky-sdk";
import type { Input } from "./input";
import { inputs, type Command } from "./shapes";

type Call = (...values: unknown[]) => Promise<unknown>;

export function call(client: ArkyClient, command: Command, input: Input, options?: RequestOptions): Promise<unknown> {
  const owner = command.path.slice(0, -1).reduce<unknown>((part, name) => (part as Input)[name], client) as Record<string, Call>;
  const method = command.path.at(-1) as string;
  if (command.positions) {
    const args = command.positions.map((name) => input[name]);
    return options !== undefined ? (owner[method] as Call)(...args, options) : (owner[method] as Call)(...args);
  }
  const takesInput = inputs(command.input).some(({ fields }) => Object.keys(fields).length > 0);
  if (takesInput) return options !== undefined ? (owner[method] as Call)(input, options) : (owner[method] as Call)(input);
  return options !== undefined ? (owner[method] as Call)(options) : (owner[method] as Call)();
}
