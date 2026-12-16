import fs from "node:fs";
import path from "node:path";
import { makeFinding } from "../../src/core/checks/findings.js";
import type { CheckResult } from "../../src/core/checks/types.js";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { ConfigBundle, KernelRuntime } from "../../src/kernel/types.js";

const TEST_TASK_TYPES = {
  [CICD_REPAIR_TYPE]: {
    flow: "implement-review",
    kind: "development" as const,
    schema: "implement",
    group: "default",
    useWhen: "repair",
  },
};

/**
 * A direct goal runtime over `root` with a folder store under `goalDir` and
 * records under `recordsDir`, with `gates` as the repo's declared gates.
 */
export function makeRuntime(
  root: string,
  goalDir: string,
  recordsDir: string,
  gates: ConfigBundle["repo"]["gates"] = [],
): KernelRuntime {
  const store = createFolderStore(
    goalDir,
    undefined,
    TEST_TASK_TYPES,
    undefined,
    recordsDir,
  );
  const goalCheckout = path.join(root, "checkout");
  fs.mkdirSync(goalCheckout, { recursive: true });
  const paths: KernelRuntime["paths"] = {
    repoRoot: goalCheckout,
    worktreeRoot: path.join(root, "worktrees"),
    sessionsDir: path.join(root, "sessions"),
    recordsRoot: root,
    goalDir,
    recordsDir,
    goalCheckout,
    integrationBranch: "factory/demo",
    artifacts: { backend: "folder", root: path.dirname(goalDir) },
  };
  return {
    store,
    paths,
    configs: {
      repo: { baseBranch: "main", setup: [], gates },
      run: { slowFastGate: { mode: "separate" } },
      process: { taskTypes: TEST_TASK_TYPES },
    } as unknown as ConfigBundle,
    limits: { flows: {}, iterations: 3, planCheckRounds: 2 },
  } as KernelRuntime;
}

/** A red JUnit check naming one failing case. */
export function junitCheck(
  gate: string,
  id: string,
  rule: string,
): CheckResult {
  return {
    name: gate,
    ok: false,
    summary: `1 failing: ${rule}`,
    output: "",
    fingerprint: `fp-${id}`,
    details: {
      findingSource: "report",
      findings: [
        makeFinding(
          {
            check: gate,
            tool: "junit",
            rule,
            severity: "error",
            message: "boom",
          },
          id,
        ),
      ],
    },
  };
}
