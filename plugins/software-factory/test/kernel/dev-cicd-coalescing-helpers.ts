import fs from "node:fs";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { cicdIncidentIdentity } from "../../src/kernel/dev-cicd-incidents.js";
import type {
  CicdIncidentDisposition,
  OpenDevCicdConcern,
  RecordedConcern,
} from "../../src/kernel/types.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import {
  setDevPipeline,
  writePipelineScript,
} from "./dev-cicd-dispatch-helpers.js";
import { makeRuntime, type setupFlowRepo } from "./s2-helpers.js";

export const SUMMARY = "tests gate wrapper cannot start on Windows";
export const EVIDENCE = "run-tests-cached.ts: turbo is not installed; exit 1";

export const disposition: CicdIncidentDisposition = {
  identity: cicdIncidentIdentity({ kind: "failing", summary: SUMMARY }),
  kind: "escalation",
  seq: 2,
  resolvedSeq: 3,
  outcome: "cannot close",
  couldNotStart: true,
  source: "dev-1 implement r1",
  worktree: "/tmp/wt/dev-1",
};

export const ESCALATION_CONCERN: RecordedConcern = {
  kind: "risk",
  calibration: "architect",
  text: `failing CI/CD concern still open after repair cicd-repair-1 closed parked: ${SUMMARY}`,
};

export const concern = (
  repeatOf: CicdIncidentDisposition | undefined,
): OpenDevCicdConcern => ({
  concernSeq: 4,
  slug: "dev-2",
  step: "implement",
  kind: "failing",
  summary: SUMMARY,
  evidence: EVIDENCE,
  ...(repeatOf ? { repeatOf } : {}),
});

/** Writes the pipeline script and config on disk without committing either. */
export function setPipeline(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  scriptBody: string,
): void {
  const cmd = writePipelineScript(repo, scriptBody, { commit: false });
  setDevPipeline(repo, [cmd], { commit: false });
}

/**
 * Runtime without Git setup: every executed pipeline command writes absolute
 * paths from its raising task worktree, so an empty directory is enough and
 * skips the integration checkout's host-latency git spawns.
 */
export async function runtimeFor(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const runtime = await makeRuntime(
    repo,
    goal,
    { fake: new FakeHarness({ id: "fake" }) },
    { prepareIntegrationCheckout: false },
  );
  fs.mkdirSync(taskWorktreePath(runtime, "dev-2"), { recursive: true });
  return runtime;
}
