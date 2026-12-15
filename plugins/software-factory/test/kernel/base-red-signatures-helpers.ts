import fs from "node:fs";
import path from "node:path";
import type { CheckResult } from "../../src/core/checks/types.js";
import type { BaseGateState } from "../../src/kernel/baseline.js";
import { makeTmp } from "../helpers/tmp.js";

export function check(
  name: string,
  output: string,
  patch: Partial<CheckResult> = {},
): CheckResult {
  return {
    name,
    ok: false,
    summary: "exit 1",
    output,
    fingerprint: `${name}:${output}`,
    ...patch,
    details: { findingSource: "log", ...(patch.details as object) },
  };
}

/** A check as `runGates`/`runBaseGates` produce it: it knows the root it ran from. */
export function rooted(
  name: string,
  output: string,
  root: string,
): CheckResult {
  return check(name, output, { details: { roots: [root] } });
}

export function base(checks: CheckResult[]): BaseGateState {
  return { commit: "base-commit", ok: false, checks };
}

export function makeRoot(
  prefix: string,
  files: Record<string, string>,
): string {
  const root = makeTmp(prefix);
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, "utf8");
  }
  return root;
}
