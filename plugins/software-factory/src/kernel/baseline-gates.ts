import { AcquireAborted } from "../core/semaphores.js";
import path from "node:path";
import { ensureWorktreeSetup } from "../core/checks/setup.js";
import type { CheckResult } from "../core/checks/types.js";
import { fingerprintText } from "../core/fingerprint.js";
import { git } from "../core/git/exec.js";
import { LEASE_WAIT_TIMEOUT_EXIT_CODE } from "../core/lease-store.js";
import type { HostPlatform } from "../core/os/types.js";
import type { ProcessResult } from "../core/proc.js";
import type { RunBudget } from "../core/run-budget-types.js";
import { errorMessage } from "../core/text.js";
import { resetBaselineWorktree } from "./baseline-reuse.js";
import { gateLoadOf } from "./gate-load.js";
import {
  capGateOutput,
  type GateInfra,
  gateOsForPlatform,
  gateRunWallSec,
  reapGateProcesses,
  runDeclaredGate,
} from "./gates.js";
import { gateStartCause } from "./gates-normalise.js";
import { isDiskFullGate } from "./infra-gates.js";
import { semaphoresFor } from "./semaphores.js";
import { configuredSemaphoreLease } from "./semaphore-leases.js";
import { gateLeaseRequest } from "./gate-lease-request.js";
import { GateLeaseWaitError } from "./gate-lease-wait-error.js";
import { MERGE_LEASE_PRIORITY } from "./next.js";
import type { ConfigBundle, GateConfig } from "./types.js";

/** A check that could not run; `checkBase` refuses to record it as red. */
function infra(
  name: string,
  cause: string,
  output = "",
  details?: unknown,
): CheckResult {
  const capped = capGateOutput(output);
  return {
    name,
    ok: false,
    summary: cause,
    output: capped.output,
    fingerprint: fingerprintText(`${name}:false:${cause}`, {
      lowercase: false,
    }),
    details: {
      kind: "infra",
      cause,
      ...gateLoadOf(details),
    } satisfies GateInfra,
  };
}

/** A gate's check; a timeout or unstartable command is infra, not a red tree. */
function gateCheck(
  gate: GateConfig,
  res: ProcessResult,
  check: CheckResult,
  platform?: HostPlatform,
  runBudget?: RunBudget,
): CheckResult {
  if (res.timedOut) {
    return infra(
      gate.id,
      `timed out after ${Number(gateRunWallSec(gate, platform, runBudget).toPrecision(4))}s`,
      check.output,
      check.details,
    );
  }
  if (res.code === LEASE_WAIT_TIMEOUT_EXIT_CODE) {
    return infra(gate.id, "lease wait timed out", check.output, check.details);
  }
  // 126/127 means the command itself could not start: an environment failure,
  // not a verdict on the tree under test.
  if (res.code === 126 || res.code === 127) {
    return infra(
      gate.id,
      `could not run: ${gateStartCause(res.stderr, res.code)}`,
      check.output,
      check.details,
    );
  }
  if (isDiskFullGate(check)) {
    return infra(
      gate.id,
      `disk full: ${check.summary}`,
      check.output,
      check.details,
    );
  }
  return check;
}

export async function runBaseGates(
  configs: ConfigBundle,
  gates: readonly GateConfig[],
  repoRoot: string,
  dir: string,
  commit: string,
  mergeFrom?: string,
  platform?: HostPlatform,
  signal?: AbortSignal,
): Promise<CheckResult[]> {
  if (gates.length === 0 && configs.repo.setup.length === 0) return [];
  const root = path.resolve(repoRoot);
  const semaphores = semaphoresFor(configs);
  const gateLease = {
    declaredIn: configs.files?.repo,
    resolve: (name: string) =>
      configuredSemaphoreLease(name, configs, repoRoot),
  };
  const ready = await resetBaselineWorktree(root, dir, commit);
  if (!ready.ok) {
    return [
      infra("baseline", `could not create baseline worktree: ${ready.error}`),
    ];
  }
  try {
    if (mergeFrom) {
      // The followBase merge tasks start from, staged but never committed: the
      // gates must see the tree the integration head gets after base is merged
      // in, not the tree either side has on its own.
      const merge = await git(
        dir,
        ["merge", "--no-commit", "--no-ff", mergeFrom],
        { allowFail: true },
      );
      if (merge.code !== 0) {
        const reason = (merge.stderr || merge.stdout).trim();
        return [
          infra(
            "baseline",
            `the base follow would not merge: ${reason}`,
            reason,
          ),
        ];
      }
    }
    const setup = await ensureWorktreeSetup({
      commands: configs.repo.setup,
      cwd: dir,
    });
    if (setup && !setup.ok) {
      return [infra("setup", setup.error ?? "setup failed")];
    }
    const checks: CheckResult[] = [];
    for (const gate of gates) {
      try {
        const run = await runDeclaredGate(
          dir,
          gate,
          semaphores,
          signal,
          undefined,
          gateOsForPlatform(platform),
          undefined,
          gateLeaseRequest(configs, repoRoot, gate.id) ?? gateLease,
          MERGE_LEASE_PRIORITY,
        );
        // An aborted command says nothing about the base; record no verdict.
        if (signal?.aborted) throw new AcquireAborted();
        checks.push(
          gateCheck(gate, run.res, run.check, platform, run.runBudget),
        );
      } catch (err) {
        if (err instanceof GateLeaseWaitError) {
          checks.push(infra(gate.id, errorMessage(err)));
          continue;
        }
        throw err;
      }
    }
    return checks;
  } finally {
    await reapGateProcesses(dir);
    // The worktree stays for the next baseline's setup reuse.
  }
}
