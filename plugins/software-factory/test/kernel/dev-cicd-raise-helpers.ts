import { CICD_ESCALATION_STEP } from "../../src/kernel/cicd-repair-types.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import type { RecordedConcern, StepRecord } from "../../src/kernel/types.js";
import { rec, script } from "./helpers.js";
import { outcome } from "./test-env.js";

export const SUMMARY = "tests gate wrapper cannot start on Windows";
export const EVIDENCE = "run-tests-cached.ts: turbo is not installed; exit 1";

export function raise(
  seq: number,
  slug: string,
  patch: {
    summary?: string;
    evidence?: string | null;
    kind?: "failing" | "too-slow" | "flaky";
  } = {},
): StepRecord {
  const summary = patch.summary ?? SUMMARY;
  const evidence =
    patch.evidence === null ? undefined : (patch.evidence ?? EVIDENCE);
  return rec(seq, {
    slug,
    step: "implement",
    round: 1,
    outcome: outcome({
      ending: { ending: "integrate" },
      summary: "development turn",
      cicdConcern: {
        kind: patch.kind ?? "failing",
        summary,
        ...(evidence ? { evidence } : {}),
      },
    }),
  });
}

export function pipeline(
  seq: number,
  concernSeq: number,
  patch: Partial<NonNullable<StepRecord["cicdPipeline"]>> = {},
): StepRecord {
  return script(seq, {
    slug: "dev-1",
    step: DEV_PIPELINE_STEP,
    ok: true,
    cicdPipeline: {
      concernSeq,
      kind: "failing",
      outcome: "cannot close",
      summary: "dev-pipeline could not run: command timed out",
      worktree: "/tmp/wt/dev-1",
      couldNotStart: true,
      ...patch,
    },
  });
}

export function escalation(
  seq: number,
  concernSeq = 1,
  concern?: RecordedConcern,
): StepRecord {
  return script(seq, {
    slug: "dev-1",
    step: CICD_ESCALATION_STEP,
    ok: true,
    cicdEscalation: {
      concernSeq,
      repairSlug: "plan:cicd-architect",
      gating: false,
    },
    outcome: outcome({
      status: "done",
      summary: "filed into the concerns funnel",
      ...(concern ? { concerns: [concern] } : {}),
    }),
  });
}
