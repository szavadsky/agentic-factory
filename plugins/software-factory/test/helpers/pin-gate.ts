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
