/** Per-turn sandbox profile for acpx dispatcher, setup, probe and prompt runs. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ensureSandboxDirs,
  type SandboxCommand,
  turnSandbox,
} from "../../core/sandbox.js";
import type { AcpxConfig } from "./config.js";
import type { AcpxRuntime } from "./turn/types.js";

const STATE_DIRS_PATH = path.resolve(
  import.meta.dir,
  "../../../config/acpx-state-dirs.json",
);

let cachedTable: Record<string, string[]> | undefined;

/** The state dirs each nested agent keeps under the operator's home, by command head. */
export function agentStateTable(): Record<string, string[]> {
  if (!cachedTable) {
    cachedTable = JSON.parse(
      fs.readFileSync(STATE_DIRS_PATH, "utf8"),
    ) as Record<string, string[]>;
  }
  return cachedTable;
}

/** The command head acpx dispatches to: positional subcommand or raw executable basename. */
function agentCommandHead(agent: string): string {
  const head = agent.trim().split(/\s+/)[0] ?? "";
  return head ? path.basename(head) : "";
}

/**
 * Builds the turn's sandbox profile for acpx: `~/.acpx`, any known or
 * configured nested-agent state dirs, the kernel records root (masked unless
 * the step is granted read-only access), plus the turn's cwd, outcome dir, launch
 * session dir, TMPDIR and extra rw paths.
 */
export function acpxTurnSandbox(
  runtime: AcpxRuntime,
  config: Pick<AcpxConfig, "agent" | "stateDirs">,
  cwd: string,
  outcomeDir = "",
  extraRw: readonly string[] = [],
  records?: { root: string; grant: boolean },
): SandboxCommand | undefined {
  if (!runtime.sandbox) return undefined;
  const head = agentCommandHead(config.agent);
  const tableDirs = head ? (agentStateTable()[head] ?? []) : [];
  const stateDirs = ensureSandboxDirs([
    path.join(os.homedir(), ".acpx"),
    ...tableDirs,
    ...(config.stateDirs ?? []),
  ]);
  return turnSandbox(runtime.sandbox, {
    cwd,
    outcomeDir,
    sessionDir: runtime.sessionDir,
    extraRw: [...extraRw, ...stateDirs],
    records: records ?? { root: runtime.recordsRoot ?? "", grant: false },
  });
}
