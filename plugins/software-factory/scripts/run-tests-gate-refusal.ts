/**
 * The tests-gate lease-refusal record the tests gate runner
 * (`scripts/run-tests.ts`) leaves when admission times out or fails. Turbo
 * rewrites task exit codes, so a caller behind turbo
 * (`scripts/run-tests-cached.ts`) cannot read the runner's exit 126 across
 * it; the record carries the refusal evidence instead, and its `kind` must
 * match `TESTS_GATE_REFUSAL_KIND` in `scripts/run-tests-cached-core.ts`,
 * which validates it.
 */
import fs from "node:fs";
import path from "node:path";
import { removeFileSync } from "../src/core/fs-retry.js";
import type { LeaseWaitReason } from "../src/core/lease-store-types.js";
import {
  TESTS_GATE_REFUSAL_KIND,
  TESTS_GATE_REFUSAL_PATH_ENV,
} from "./gate-lease-env.js";

export const GATE_REFUSAL_EXIT_CODE = 126;

/** Inputs written to the tests-gate admission refusal record. */
export interface GateAdmissionRefusal {
  semaphores: readonly string[];
  timeoutMs: number;
  detail: string;
  holders: readonly string[];
  waitingFor?: readonly LeaseWaitReason[];
  /** This run's token; `JSON.stringify` drops it when undeclared. */
  token?: string | undefined;
}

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
  removeFileSync(record);
  return record;
}

/** Record gate admission refusal evidence at `record`. */
export function recordGateRefusal(
  record: string,
  input: GateAdmissionRefusal,
): void {
  const refusal = {
    kind: TESTS_GATE_REFUSAL_KIND,
    semaphores: [...input.semaphores],
    timeoutMs: input.timeoutMs,
    detail: input.detail,
    holders: [...input.holders],
    token: input.token,
    ...(input.waitingFor === undefined
      ? {}
      : { waitingFor: [...input.waitingFor] }),
  };
  try {
    fs.writeFileSync(record, `${JSON.stringify(refusal)}\n`);
  } catch (writeError) {
    console.error(
      `tests gate: refusal record unwritten: ${String(writeError)}`,
    );
  }
}

/** Report an admission fault in one line, record it when requested, exit 126. */
export function failGateAdmission(options: {
  label: string;
  recordPath: string | undefined;
  detail: string;
  semaphores?: readonly string[];
  timeoutMs?: number;
  holders?: readonly string[];
  waitingFor?: readonly LeaseWaitReason[];
  exceeded?: boolean;
  token?: string | undefined;
}): never {
  const detail =
    options.detail
      .replace(/\s*\r?\n\s*/g, " ")
      .trim()
      .replace(/^Error:\s*/, "") || "unknown error";
  const holders = options.holders ?? [];
  const suffix = holders.length > 0 ? `; ${holders.join("; ")}` : "";
  console.error(
    `${options.label}: ${options.exceeded ? "lease wait exceeded" : "lease admission failed"}: ${detail}${suffix}`,
  );
  if (options.recordPath !== undefined) {
    recordGateRefusal(options.recordPath, {
      semaphores: options.semaphores ?? [],
      timeoutMs: options.timeoutMs ?? 0,
      detail,
      holders,
      token: options.token,
      ...(options.waitingFor !== undefined
        ? { waitingFor: options.waitingFor }
        : {}),
    });
  }
  process.exit(GATE_REFUSAL_EXIT_CODE);
}
