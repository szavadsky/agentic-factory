/**
 * The tests-gate lease-refusal record the tests gate runner
 * (`scripts/run-tests.ts`) leaves when admission times out. Turbo rewrites
 * task exit codes, so a caller behind turbo (`scripts/run-tests-cached.ts`)
 * cannot read the runner's exit 126 across it; the record carries the holder
 * evidence instead, and its `kind` must match `TESTS_GATE_REFUSAL_KIND` in
 * `scripts/run-tests-cached-core.ts`, which validates it.
 */
import fs from "node:fs";
import path from "node:path";
import type { LeaseWaitTimeoutError } from "../src/core/lease-store.js";
import {
  gateLeaseHolders,
  TESTS_GATE_REFUSAL_KIND,
  TESTS_GATE_REFUSAL_PATH_ENV,
} from "./gate-lease-env.js";

/**
 * The declared refusal record path (`FACTORY_TESTS_GATE_REFUSAL_PATH`),
 * resolved and cleared so only this run's admission can write it; test
 * workers never inherit the variable (scripts/run-tests-env.ts). Undefined
 * when the caller declares no record.
 */
export function declaredGateRefusalPath(): string | undefined {
  const declared = process.env[TESTS_GATE_REFUSAL_PATH_ENV];
  if (!declared) return undefined;
  const record = path.resolve(declared);
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.rmSync(record, { force: true });
  return record;
}

/** Record a gate-wait timeout's holders from its status at `record`. */
export function recordGateRefusal(
  record: string,
  error: LeaseWaitTimeoutError,
  semaphoreNames: readonly string[],
): void {
  const refusal = {
    kind: TESTS_GATE_REFUSAL_KIND,
    semaphores: [...semaphoreNames],
    timeoutMs: error.waitLimitMs,
    holders: gateLeaseHolders(error.status, semaphoreNames),
  };
  try {
    fs.writeFileSync(record, `${JSON.stringify(refusal)}\n`);
  } catch (writeError) {
    console.error(
      `tests gate: refusal record unwritten: ${String(writeError)}`,
    );
  }
}
