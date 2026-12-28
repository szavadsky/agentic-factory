/** Argument parsing: the option table, node:util's parseArgs and the parsed shape. */

import { parseArgs } from "node:util";
import { OPTIONS } from "./options.js";
import type { OptionSpec, ParsedArgs } from "./types.js";

/** parseArgs rejects an explicit undefined short alias, so omit it. */
function parseConfig(option: OptionSpec) {
  const short = option.short === undefined ? {} : { short: option.short };
  if (option.type === "string") {
    return option.multiple
      ? { type: "string" as const, multiple: true as const, ...short }
      : { type: "string" as const, ...short };
  }
  return { type: "boolean" as const, ...short };
}

/** parseArgs configs keyed by the long flag without its leading dashes. */
const PARSE_OPTIONS = Object.fromEntries(
  OPTIONS.map((option) => [option.flag.slice(2), parseConfig(option)]),
);

function unknownOption(message: string): Error | undefined {
  const match = /Unknown option '([^']+)'/.exec(message);
  return match === null ? undefined : new Error(`unknown option "${match[1]}"`);
}

/** parseArgs rejects a missing or ambiguous value before the option's own
 * check runs; replay it with an empty value so each flag keeps one wording. */
function missingValue(message: string, result: ParsedArgs): Error | undefined {
  const flag = /Option '(--[^' ]+)/.exec(message)?.[1];
  const option = OPTIONS.find((candidate) => candidate.flag === flag);
  if (option?.type !== "string") return undefined;
  try {
    option.apply(result, "");
  } catch (invalid) {
    return invalid instanceof Error ? invalid : new Error(String(invalid));
  }
  return undefined;
}

function parseError(error: unknown, result: ParsedArgs): Error {
  if (!(error instanceof Error)) return new Error(String(error));
  const code = (error as NodeJS.ErrnoException).code;
  const translated =
    code === "ERR_PARSE_ARGS_UNKNOWN_OPTION"
      ? unknownOption(error.message)
      : code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE"
        ? missingValue(error.message, result)
        : undefined;
  return translated ?? error;
}

function parsedArgs(args: string[], result: ParsedArgs) {
  try {
    return parseArgs({
      args,
      options: PARSE_OPTIONS,
      allowPositionals: true,
    });
  } catch (error) {
    throw parseError(error, result);
  }
}

export function parseCliArgs(args: string[]): ParsedArgs {
  const result: ParsedArgs = {
    repo: process.cwd(),
    help: false,
    version: false,
  };
  const parsed = parsedArgs(args, result);
  for (const option of OPTIONS) {
    const value = parsed.values[option.flag.slice(2)];
    if (value === undefined) continue;
    if (option.type === "string") {
      if (option.multiple && Array.isArray(value)) {
        for (const entry of value) option.apply(result, String(entry));
      } else {
        option.apply(result, String(value));
      }
    } else option.apply(result);
  }
  const [command, file, ...extra] = parsed.positionals;
  result.command = command;
  result.file = file;
  if (extra.length > 0) result.extra = extra;
  return result;
}
