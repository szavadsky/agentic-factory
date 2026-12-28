/** Usage text generated from the command and option definitions. */

import { OPTIONS } from "./options.js";
import { COMMANDS } from "./spec.js";
import type { CommandOption, CommandSpec, OptionSpec } from "./types.js";

/** Description column; narrow tables keep the help's historical alignment. */
const COLUMN = 23;

function optionLabel(option: OptionSpec, override?: string): string {
  const short = option.short ? `, -${option.short}` : "";
  const value = override ?? option.value;
  return `${option.flag}${short}${value ? ` ${value}` : ""}`;
}

function table(rows: readonly { label: string; text: string }[]): string {
  const width = Math.max(COLUMN, ...rows.map(({ label }) => label.length));
  return rows
    .map(({ label, text }) => `  ${label.padEnd(width)}  ${text}`)
    .join("\n");
}

function optionSyntax({ option, value, required }: CommandOption): string {
  const label = optionLabel(option, value);
  return required ? label : `[${label}]`;
}

function synopsis(command: CommandSpec, prefix = "factory"): string {
  const options = command.options.map(optionSyntax);
  const parts =
    command.positionals === undefined
      ? options
      : command.positionals.startsWith("-- ")
        ? [...options, command.positionals]
        : [command.positionals, ...options];
  return parts.length > 0
    ? `${prefix} ${command.name} ${parts.join(" ")}`
    : `${prefix} ${command.name}`;
}

function subcommandTable(
  command: CommandSpec,
  subcommands: readonly CommandSpec[],
  prefix: string,
): string {
  const width = Math.max(COLUMN, ...subcommands.map((sub) => sub.name.length));
  const subPrefix = `${prefix} ${command.name}`;
  return subcommands
    .map(
      (sub) =>
        `  ${sub.name.padEnd(width)}  ${sub.summary}\n` +
        `  ${"".padEnd(width)}  ${synopsis(sub, subPrefix)}`,
    )
    .join("\n");
}

function uniqueOptions(command: CommandSpec): readonly CommandOption[] {
  const seen = new Set<string>();
  const collected: CommandOption[] = [];
  const all = [
    ...command.options,
    ...(command.subcommands ?? []).flatMap((sub) => sub.options),
  ];
  for (const entry of all) {
    if (seen.has(entry.option.flag)) continue;
    seen.add(entry.option.flag);
    collected.push(entry);
  }
  return collected;
}

function commandUsage(command: CommandSpec, prefix = "factory"): string {
  const sections = ["", synopsis(command, prefix), "", command.description];
  if (command.subcommands && command.subcommands.length > 0) {
    sections.push(
      "",
      "Subcommands:",
      subcommandTable(command, command.subcommands, prefix),
    );
  }
  const options = uniqueOptions(command);
  if (options.length > 0) {
    sections.push(
      "",
      "Options:",
      table(
        options.map(({ option, value }) => ({
          label: optionLabel(option, value),
          text: option.description,
        })),
      ),
    );
  }
  sections.push("");
  return sections.join("\n");
}

export const ROOT_USAGE = [
  "",
  "software-factory",
  "",
  "Commands:",
  table(
    COMMANDS.map((command) => ({
      label: command.name,
      text: command.summary,
    })),
  ),
  "",
  "Options:",
  table(
    OPTIONS.filter((option) => option.global).map((option) => ({
      label: optionLabel(option),
      text: option.description,
    })),
  ),
  "",
].join("\n");

/** The help page for one command or subcommand; undefined when not defined. */
export function usageFor(
  command: string | undefined,
  subcommand?: string,
): string | undefined {
  if (command === undefined) return ROOT_USAGE;
  const spec = COMMANDS.find((candidate) => candidate.name === command);
  if (spec === undefined) return undefined;
  if (spec.subcommands && subcommand !== undefined) {
    const sub = spec.subcommands.find(
      (candidate) => candidate.name === subcommand,
    );
    return sub === undefined
      ? undefined
      : commandUsage(sub, `factory ${spec.name}`);
  }
  return commandUsage(spec);
}
