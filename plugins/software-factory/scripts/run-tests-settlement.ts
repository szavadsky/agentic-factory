/**
 * The sweep-settlement record the tests gate runner (`scripts/run-tests.ts`)
 * leaves when a sweep's seam settlement stays unresolved. Turbo may rewrite
 * the runner's exit 126, so a caller behind turbo
 * (`scripts/run-tests-cached.ts`) cannot rely on the code or on whether a
 * JUnit report exists; the record carries the failure instead, plus the
 * invocation token only this run's runner received. Its `kind` must match
 * `SETTLEMENT_FAILURE_KIND` in `scripts/run-tests-cached-core.ts`, which
 * validates it against that token.
 */
import fs from "node:fs";
import path from "node:path";
import { removeFileSync } from "../src/core/fs-retry.js";
import type { SeamCleanupUnresolvedError } from "../src/core/seam-processes.js";

/**
 * The declared settlement record path (`FACTORY_SETTLEMENT_PATH`), resolved
 * and cleared so only this run's runner can write it; test workers never
 * inherit the variable (scripts/run-tests-env.ts). Undefined when the
 * caller declares no record.
 */
export function declaredSettlementPath(): string | undefined {
  const declared = process.env.FACTORY_SETTLEMENT_PATH;
  if (!declared) return undefined;
  const record = path.resolve(declared);
  fs.mkdirSync(path.dirname(record), { recursive: true });
  removeFileSync(record);
  return record;
}

/**
 * This invocation's settlement token (`FACTORY_SETTLEMENT_TOKEN`), or
 * undefined when the caller declares none. A record without the caller's
 * token proves nothing beyond this run.
 */
export function declaredSettlementToken(): string | undefined {
  const declared = process.env.FACTORY_SETTLEMENT_TOKEN;
  return declared ? declared : undefined;
}

/** Record an unresolved sweep settlement at `record`, ahead of the exit 126. */
export function recordSettlementFailure(
  record: string,
  token: string | undefined,
  error: SeamCleanupUnresolvedError,
): void {
  const failure = {
    kind: "sweep-settlement-unresolved",
    token: token ?? null,
    seamId: error.seamId,
    message: error.message,
  };
  try {
    fs.writeFileSync(record, `${JSON.stringify(failure)}\n`);
  } catch (writeError) {
    console.error(
      `tests gate: sweep settlement record unwritten: ${String(writeError)}`,
    );
  }
}
