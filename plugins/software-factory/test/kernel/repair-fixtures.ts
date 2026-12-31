import type { StepRecord } from "../../src/kernel/types.js";
import { script } from "./helpers.js";

const TEST_FILE = "suite/a.test.ts";

/** A red checks record whose gates each fail `TEST_FILE` with one finding. */
export function redFindingsCheck(seq: number, gates = ["unit"]): StepRecord {
  return script(seq, {
    step: "checks",
    ok: false,
    checks: gates.map((name) => ({
      name,
      ok: false,
      summary: `1 failing: ${TEST_FILE} > times out`,
      output: `${TEST_FILE} > times out`,
      fingerprint: `fp-${name}`,
      details: {
        findings: [
          {
            check: name,
            tool: "ctrf",
            file: TEST_FILE,
            rule: "times out",
            severity: "error",
            message: "times out",
            fingerprint: `fp-${name}`,
          },
        ],
      },
    })),
  });
}
