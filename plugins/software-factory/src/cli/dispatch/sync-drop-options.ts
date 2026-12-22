/** CLI options for `factory accept-sync-drop`. */

import type { ParsedArgs, ValueOptionSpec } from "./types.js";

function trimmedOption(
  flag: string,
  value: string,
  description: string,
  missing: string,
  assign: (result: ParsedArgs, text: string) => void,
): ValueOptionSpec {
  return {
    type: "string",
    flag,
    value,
    description,
    apply: (result, raw) => {
      const text = raw.trim();
      if (!text) throw new Error(`${flag} requires ${missing}`);
      assign(result, text);
    },
  };
}

export const task = trimmedOption(
  "--task",
  "<slug>",
  "Task slug whose dropped sync change is accepted",
  "a slug",
  (result, value) => {
    result.task = value;
  },
);

export const merge = trimmedOption(
  "--merge",
  "<commit>",
  "Sync merge commit hash whose dropped change is accepted",
  "a commit hash",
  (result, value) => {
    result.merge = value;
  },
);

export const reason = trimmedOption(
  "--reason",
  "<text>",
  "Reason recorded in status for accepting the dropped sync change",
  "a reason",
  (result, value) => {
    result.reason = value;
  },
);

export const repoName = trimmedOption(
  "--repo-name",
  "<name>",
  "Repository basename (required for multi-repo goals)",
  "a name",
  (result, value) => {
    result.repoName = value;
  },
);
