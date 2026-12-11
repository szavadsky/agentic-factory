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

/** A pin build whose recorded gate is red on typecheck. */
export function redPin(root: string): string {
  const build = path.join(root, "pins", "0123456789ab");
  fs.mkdirSync(build, { recursive: true });
  fs.writeFileSync(
    path.join(build, PIN_GATE_FILE),
    JSON.stringify({
      rev: "0123456789ab",
      typecheck: "fail",
      tests: "pass",
      at: "2026-01-02T03:04:05.000Z",
    }),
  );
  return build;
}
