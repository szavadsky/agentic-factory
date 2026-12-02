/** Step-record builders shared by the derive tests. */

import type { StepRecord } from "../../src/kernel/types.js";
import { cause, rec, script } from "./helpers.js";

export const doneCheck = (seq: number): StepRecord =>
  script(seq, {
    step: "checks",
    ok: true,
    checks: [],
    startedAt: new Date(seq).toISOString(),
  });

export const redCheck = (seq: number): StepRecord =>
  script(seq, {
    step: "checks",
    ok: false,
    checks: [
      {
        name: "unit",
        ok: false,
        summary: "exit 1",
        output: "boom",
        fingerprint: "x",
      },
    ],
  });

export const review = (
  seq: number,
  verdict: "approve" | "changes" | "reject",
  round = 1,
): StepRecord =>
  rec(seq, {
    step: "review",
    round,
    startedAt: new Date(seq).toISOString(),
    outcome: {
      status: "done",
      summary: `review r${round}`,
      concerns: [],
      forward: [],
      verdict,
    },
  });

export const implement = (
  seq: number,
  round = 1,
  patch: Partial<StepRecord> = {},
): StepRecord =>
  rec(seq, {
    step: "implement",
    round,
    startedAt: new Date(seq).toISOString(),
    outcome: {
      status: "done",
      summary: "implemented",
      concerns: [],
      forward: [],
    },
    ...patch,
  });

/** One task's records through a landing merge: implement, green checks, approve, merge. */
export const mergedTask = (slug: string, seq: number): StepRecord[] => [
  implement(seq, 1, { slug }),
  { ...doneCheck(seq + 1), slug },
  { ...review(seq + 2, "approve"), slug },
  script(seq + 3, { slug, step: "merge", ok: true, commit: `commit-${slug}` }),
];

export const parkTask = (slug: string, seq: number): StepRecord =>
  script(seq, {
    slug,
    step: "park",
    ok: true,
    cause: cause("empty-diff: no changes"),
  });

export const cancelTask = (slug: string, seq: number): StepRecord =>
  script(seq, {
    slug,
    step: "cancel",
    ok: true,
    cause: cause("cancelled"),
  });

export const checks = (seq: number, ok = true): StepRecord =>
  script(seq, {
    step: "checks",
    ok,
    checks: [],
    startedAt: new Date(seq).toISOString(),
  });

export const advance = (
  seq: number,
  tree: string,
  headTree?: string,
): StepRecord =>
  script(seq, {
    step: "base-advance",
    ok: true,
    tree,
    ...(headTree !== undefined ? { headTree } : {}),
    startedAt: new Date(seq).toISOString(),
  });
