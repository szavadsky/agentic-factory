import { describe, expect, it } from "bun:test";
import { derive } from "../../src/kernel/derive.js";
import { STOPPED_TASK_SETTLER_STEP } from "../../src/kernel/pending-signal.js";
import type { Cause, StepRecord } from "../../src/kernel/types.js";
import {
  doneCheck,
  implement,
  review,
  settlerVerdict,
} from "./derive-builders.js";
import { causeText, rec, script, task } from "./helpers.js";

/** Records through an approved landing whose merge failed with `mergeCause`. */
function approvedMergeFailure(mergeCause: Cause): StepRecord[] {
  return [
    implement(1, 1, { tree: "tree-1", commit: "c1", base: "c0" }),
    doneCheck(2),
    review(3, "approve", 1),
    script(4, { step: "merge", ok: false, cause: mergeCause }),
  ];
}

const missingBranch: Cause = {
  kind: "merge-failed",
  detail: 'branch "factory-task/demo/a" does not exist',
};

describe("merge failure disposition", () => {
  it("sends a missing-branch merge failure to the settler instead of parking", () => {
    const state = derive([task("a")], approvedMergeFailure(missingBranch));
    expect(state.tasks.a!.phase).toBe("stopped-task-settler");
    expect(state.tasks.a!.park).toBeUndefined();
    expect(state.tasks.a!.pendingSignal).toEqual({
      kind: "merge-failed",
      evidence: 'merge-failed: branch "factory-task/demo/a" does not exist',
    });
  });

  it("parks with the settler's verdict when it rejects a merge failure", () => {
    const state = derive(
      [task("a")],
      [
        ...approvedMergeFailure(missingBranch),
        settlerVerdict(5, "reject", 1, "branch is gone; park it"),
      ],
    );
    expect(state.tasks.a!.phase).toBe("parked");
    expect(state.tasks.a!.cause?.kind).toBe("merge-failed");
    expect(causeText(state.tasks.a!.cause)).toContain("does not exist");
    expect(causeText(state.tasks.a!.cause)).toContain(
      "the settler rejected: branch is gone; park it",
    );
  });

  it("retries the landing when the settler approves a merge failure", () => {
    const state = derive(
      [task("a")],
      [...approvedMergeFailure(missingBranch), settlerVerdict(5, "approve")],
    );
    expect(state.tasks.a!.phase).toBe("merge");
    expect(state.tasks.a!.park).toBeUndefined();
    expect(state.tasks.a!.pendingSignal).toBeUndefined();
  });

  it("grants a fix round when the settler asks for changes on a merge failure", () => {
    const state = derive(
      [task("a")],
      [
        ...approvedMergeFailure(missingBranch),
        settlerVerdict(5, "changes", 1, "restore the branch and land it"),
      ],
    );
    expect(state.tasks.a!.phase).toBe("implement");
    expect(state.tasks.a!.round).toBe(2);
    expect(state.tasks.a!.park).toBeUndefined();
  });

  it("sends a displaced integration ref to the settler for a fresh landing", () => {
    const displaced: Cause = {
      kind: "integration-moved",
      detail: "expected c0, found c9",
    };
    const signalled = derive([task("a")], approvedMergeFailure(displaced));
    expect(signalled.tasks.a!.pendingSignal).toEqual({
      kind: "merge-failed",
      evidence: "integration-moved: expected c0, found c9",
    });
    const approved = derive(
      [task("a")],
      [...approvedMergeFailure(displaced), settlerVerdict(5, "approve")],
    );
    expect(approved.tasks.a!.phase).toBe("merge");
    expect(approved.tasks.a!.park).toBeUndefined();
  });

  it("holds a dropped-diff merge failure the settler answers with no verdict", () => {
    const dropped: Cause = {
      kind: "merge-failed",
      detail: "squash merge dropped implement changes: a.txt",
    };
    const state = derive(
      [task("a")],
      [
        ...approvedMergeFailure(dropped),
        rec(5, {
          step: STOPPED_TASK_SETTLER_STEP,
          outcome: {
            ending: { ending: "integrate" },
            summary: "judged nothing",
            concerns: [],
            forward: [],
          },
        }),
      ],
    );
    expect(state.tasks.a!.status).toBe("pending");
    expect(state.tasks.a!.phase).toBe("held");
    expect(state.tasks.a!.park).toBeUndefined();
    expect(state.tasks.a!.cause?.kind).toBe("held");
    expect(causeText(state.tasks.a!.cause)).toContain(
      "settler turn delivered no review verdict",
    );
  });

  it("holds a merge failure the settler keeps approving past its call bound", () => {
    const prefix = approvedMergeFailure(missingBranch);
    const state = derive(
      [task("a")],
      [
        ...prefix,
        settlerVerdict(5, "approve"),
        script(6, { step: "merge", ok: false, cause: missingBranch }),
        settlerVerdict(7, "approve"),
        script(8, { step: "merge", ok: false, cause: missingBranch }),
        settlerVerdict(9, "approve"),
        script(10, { step: "merge", ok: false, cause: missingBranch }),
      ],
    );
    expect(state.tasks.a!.status).toBe("pending");
    expect(state.tasks.a!.phase).toBe("held");
    expect(state.tasks.a!.park).toBeUndefined();
    expect(state.tasks.a!.cause?.kind).toBe("held");
    expect(causeText(state.tasks.a!.cause)).toContain(
      "the settler spent its 3 calls",
    );
  });

  it("finishes an approved no-progress landing without a merge and unblocks dependents", () => {
    const noProgress: Cause = {
      kind: "no-progress",
      detail: 'task branch "factory-task/demo/a" has no changes since dispatch',
    };
    const tasks = [task("a"), task("b", { deps: ["a"] })];
    const signalled = derive(tasks, approvedMergeFailure(noProgress));
    expect(signalled.tasks.a!.phase).toBe("stopped-task-settler");
    expect(signalled.tasks.a!.pendingSignal).toEqual({
      kind: "no-progress",
      evidence:
        'merge landed nothing: task branch "factory-task/demo/a" has no changes since dispatch',
    });
    expect(signalled.tasks.b!.status).toBe("pending");

    const approved = derive(tasks, [
      ...approvedMergeFailure(noProgress),
      settlerVerdict(5, "approve"),
    ]);
    expect(approved.tasks.a!.phase).toBe("finish");
    expect(approved.tasks.a!.park).toBeUndefined();

    const finished = derive(tasks, [
      ...approvedMergeFailure(noProgress),
      settlerVerdict(5, "approve"),
      script(6, { step: "finish", ok: true }),
    ]);
    expect(finished.tasks.a!.status).toBe("finished");
    expect(finished.tasks.b!.phase).toBe("implement");
    expect(finished.tasks.b!.status).toBe("ready");
  });
});
