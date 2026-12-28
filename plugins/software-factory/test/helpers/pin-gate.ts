import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import {
  PIN_GATE_FILE,
  pinGateSchema,
} from "../../src/kernel/preflight/pin.js";
import type { PinGate } from "../../src/kernel/preflight/types.js";

/** Reads and parses the recorded pin gate file under a pin build directory. */
export function gateAt(build: string): PinGate {
  return pinGateSchema.parse(
    yaml.parse(fs.readFileSync(path.join(build, PIN_GATE_FILE), "utf8")),
  );
}

export const PIN_TEST_REV = "0123456789ab";
const GREEN_AT = "2026-11-23T00:00:00.000Z";

/** Writes a pin gate record for `build`, defaulting verdicts to pass. */
export function writeGate(build: string, gate: Partial<PinGate>): void {
  const record: PinGate = {
    rev: path.basename(build),
    typecheck: "pass",
    tests: "pass",
    at: GREEN_AT,
    ...gate,
  };
  fs.writeFileSync(path.join(build, PIN_GATE_FILE), JSON.stringify(record));
}

/** A pin build dir named by its rev, with the given gate record (null omits it). */
export function pinDir(
  root: string,
  rev = PIN_TEST_REV,
  gate: Partial<PinGate> | null = {},
): string {
  const build = path.join(root, "pins", rev);
  fs.mkdirSync(build, { recursive: true });
  if (gate !== null) writeGate(build, gate);
  return build;
}

/** A pin build whose recorded gate is red on typecheck. */
export function redPin(root: string): string {
  return pinDir(root, PIN_TEST_REV, {
    typecheck: "fail",
    at: "2026-01-02T03:04:05.000Z",
  });
}
