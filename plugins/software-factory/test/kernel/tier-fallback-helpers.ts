import { FakeHarness } from "../../src/harness/fake/index.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import {
  type FlowRepoOptions,
  makeRuntime,
  setupFlowRepo,
} from "./s2-helpers.js";

export const implementerVars = {
  cleanliness_revision: "false",
  task_path: "/g/tasks/a.md",
  report_path: "",
  front_pack: "",
  worktree: "/wt/a",
  resume_note: "",
  setup_command: "none",
  gate_commands: "none",
  base_gates: "not recorded",
  findings: "",
};

export const BASE_ALIASES = {
  architect: { harness: "a", model: "ma-arch" },
  pm: { harness: "a", model: "ma-pm" },
  reviewer: { harness: "b", model: "mb-review" },
  steward: { harness: "a", model: "ma-steward" },
};

type AliasSpec = NonNullable<FlowRepoOptions["aliases"]>[string];

export async function tierRuntime(
  implementer: AliasSpec,
  extraAliases: Record<string, AliasSpec> = {},
  limits: Record<string, unknown> = {},
): Promise<{
  repo: TmpRepo;
  runtime: KernelRuntime;
  a: FakeHarness;
  b: FakeHarness;
}> {
  const { repo, goal } = setupFlowRepo({
    semaphores: [{ name: "overall", max: 2 }],
    limits: {
      overallSemaphore: "overall",
      // latch-persistence tests must not depend on wall-clock speed; interval tests configure their own.
      infraRetrySeconds: 3600,
      ...limits,
    },
    aliases: { ...BASE_ALIASES, ...extraAliases, implementer },
  });
  const a = new FakeHarness({ id: "a" });
  const b = new FakeHarness({ id: "b" });
  const runtime = await makeRuntime(repo, goal, { a, b });
  return { repo, runtime, a, b };
}
