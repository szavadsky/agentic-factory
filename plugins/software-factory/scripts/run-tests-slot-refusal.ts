/**
 * The slot-refusal record the tests gate runner (`scripts/run-tests.ts`)
 * leaves when admission times out. Turbo rewrites task exit codes, so a
 * caller behind turbo (`scripts/run-tests-cached.ts`) cannot read the
 * runner's exit 126 across it; the record carries the holder evidence
 * instead, and its `kind` must match `SLOT_REFUSAL_KIND` in
 * `scripts/run-tests-cached-core.ts`, which validates it.
 */
import fs from "node:fs";
import path from "node:path";
import type { TestSlotTimeoutError } from "../src/core/test-slots.js";

/**
 * The declared refusal record path (`FACTORY_SLOT_REFUSAL_PATH`), resolved
 * and cleared so only this run's admission can write it; test workers never
 * inherit the variable (scripts/run-tests-env.ts). Undefined when the
 * caller declares no record.
 */
export function declaredSlotRefusalPath(): string | undefined {
  const declared = process.env.FACTORY_SLOT_REFUSAL_PATH;
  if (!declared) return undefined;
  const record = path.resolve(declared);
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.rmSync(record, { force: true });
  return record;
}

/** Record a slot-wait timeout's holders at `record`, ahead of the exit 126. */
export function recordSlotRefusal(
  record: string,
  error: TestSlotTimeoutError,
): void {
  const refusal = {
    kind: "host-test-slot-timeout",
    timeoutMs: error.timeoutMs,
    holders: error.holders,
  };
  try {
    fs.writeFileSync(record, `${JSON.stringify(refusal)}\n`);
  } catch (writeError) {
    console.error(
      `tests gate: slot refusal record unwritten: ${String(writeError)}`,
    );
  }
}
