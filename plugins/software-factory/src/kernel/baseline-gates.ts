import { LeaseAbortedError } from "../core/lease-store.js";
import path from "node:path";
import { ensureWorktreeSetup } from "../core/checks/setup.js";
import type { CheckResult } from "../core/checks/types.js";
import { fingerprintText } from "../core/fingerprint.js";
import { git } from "../core/git/exec.js";
import type { HostPlatform } from "../core/os/types.js";
import { resetBaselineWorktree } from "./baseline-reuse.js";
import { capGateOutput, reapGateProcesses } from "./gates.js";
import { judgeTree, judgedChecks } from "./gate-tree.js";
import { gateLoadOf } from "./gate-load.js";
import { gateTimingDetails } from "./gate-timing.js";
import { isDiskFullGate } from "./infra-gates.js";
import { MERGE_LEASE_PRIORITY } from "./next.js";
import type {
  ArtifactStore,
  ConfigBundle,
  GateConfig,
  StepRecord,
} from "./types.js";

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
      ...gateTimingDetails(details),
    },
  };
}

/** A baseline gate's check; a timeout or unstartable command is infra, not a red tree. */
function gateCheck(gate: GateConfig, check: CheckResult): CheckResult {
  if (check.ok) return check;
  if (isDiskFullGate(check)) {
    return infra(
      gate.id,
      `disk full: ${check.summary}`,
      check.output,
      check.details,
    );
  }
  const details =
    typeof check.details === "object" && check.details !== null
      ? (check.details as { kind?: unknown; cause?: unknown })
      : undefined;
  if (
    details?.kind === "infra" &&
    typeof details.cause === "string" &&
    /^exit 12[67]/.test(check.summary)
  ) {
    return infra(
      gate.id,
      `could not run: ${details.cause}`,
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
  store: ArtifactStore,
  mergeFrom?: string,
  platform?: HostPlatform,
  signal?: AbortSignal,
  tree?: string,
  records?: readonly StepRecord[],
): Promise<CheckResult[]> {
  if (gates.length === 0 && configs.repo.setup.length === 0) return [];
  const root = path.resolve(repoRoot);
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
    const key =
      tree ??
      (mergeFrom ? (await git(dir, ["write-tree"])).stdout.trim() : commit);
    const judged = await judgeTree({
      env: { configs, paths: { repoRoot: root }, store },
      cwd: dir,
      tree: key,
      gates,
      reuse: "any",
      records,
      skips: false,
      platform,
      signal,
      leasePriority: MERGE_LEASE_PRIORITY,
      mapCheck: (gate, check) => gateCheck(gate, check),
    });
    // An aborted command says nothing about the base; record no verdict.
    if (signal?.aborted) throw new LeaseAbortedError();
    return judgedChecks(judged);
  } finally {
    await reapGateProcesses(dir);
    // The worktree stays for the next baseline's setup reuse.
  }
}
