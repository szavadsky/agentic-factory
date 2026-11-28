/** Usage text generated from the command and option definitions. */

import { COMMANDS, OPTIONS } from "./spec.js";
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

function synopsis(command: CommandSpec): string {
  const parts = command.positionals === undefined ? [] : [command.positionals];
  parts.push(...command.options.map(optionSyntax));
  return `factory ${command.name} ${parts.join(" ")}`;
}

function commandUsage(command: CommandSpec): string {
  return [
    "",
    synopsis(command),
    "",
    command.description,
    "",
    "Options:",
    table(
      command.options.map(({ option, value }) => ({
        label: optionLabel(option, value),
        text: option.description,
      })),
    ),
    "",
  ].join("\n");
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

/** The help page for one command; undefined when no such command is defined. */
export function usageFor(command: string | undefined): string | undefined {
  if (command === undefined) return ROOT_USAGE;
  const spec = COMMANDS.find((candidate) => candidate.name === command);
  return spec === undefined ? undefined : commandUsage(spec);
}
