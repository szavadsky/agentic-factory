/**
 * Goal-scoped gate fault state persisted beside the runtime's fault ledger:
 * identical gate timeout/host-kill streaks and gate down marks survive a
 * relaunch, so three identical faults across launches reach one infra consult
 * and one operator mark-down. Sibling of `infra-handling.yaml` under the
 * kernel records root; a missing file is empty state, a malformed one names
 * the file instead of silently dropping fault history.
 */
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { writeTextSync } from "../core/atomic-write.js";
import { isENOENT } from "../core/fs.js";
import { parseRecord } from "./findings.js";
import {
  gateFaultStateSchema,
  type PersistedGateFaultState,
} from "./gate-fault-store-types.js";

const STATE_FILE = "gate-faults.yaml";

export class GateFaultStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateFaultStateError";
  }
}

export function gateFaultStatePath(recordsDir: string): string {
  return path.join(recordsDir, STATE_FILE);
}

function emptyGateFaultState(): PersistedGateFaultState {
  return { version: 1, streaks: [], down: [] };
}

export function loadGateFaultState(
  recordsDir: string,
): PersistedGateFaultState {
  const file = gateFaultStatePath(recordsDir);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (isENOENT(err)) return emptyGateFaultState();
    throw new GateFaultStateError(`${file}: ${(err as Error).message}`);
  }
  const parsed = parseRecord(text, gateFaultStateSchema, {
    empty: emptyGateFaultState(),
  });
  if (!parsed.ok) {
    const detail =
      parsed.kind === "yaml" ? parsed.message : parsed.findings.join("; ");
    throw new GateFaultStateError(`${file}: ${detail}`);
  }
  return parsed.data;
}

/** Saves a deterministic snapshot synchronously so a crash still carries the fault. */
export function saveGateFaultState(
  recordsDir: string,
  state: PersistedGateFaultState,
): void {
  const data: PersistedGateFaultState = {
    version: 1,
    streaks: [...state.streaks].sort((a, b) =>
      a.target.localeCompare(b.target),
    ),
    down: [...state.down].sort((a, b) => a.target.localeCompare(b.target)),
  };
  writeTextSync(gateFaultStatePath(recordsDir), yaml.stringify(data));
}
