import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { derive } from "../../src/kernel/derive.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  type makeRuntime,
  type setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { scriptStallTurn } from "./stall-helpers.js";
import { outcome } from "./test-env.js";

export function bumpRevision(
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  slug: string,
): void {
  const file = path.join(runtime.store.tasksDir, `${slug}.md`);
  const current = parseTaskFile(fs.readFileSync(file, "utf8"), slug);
  fs.writeFileSync(
    file,
    renderTaskFile({
      ...current,
      revision: current.revision + 1,
      body: `${current.body}\nKeep the kept work and finish it.`,
    }),
    "utf8",
  );
}

export function scriptMovedHeadTurns(harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "clash.txt"), "beta\n", "utf8");
      ctx.writeOutcome(
        outcome({
          ending: {
            ending: "do-not-integrate",
            wrong: "beta left the clash open",
            wouldHelp: "settle the clash against the moved head",
          },
          summary: "beta left the clash open",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "beta", step: "implement" }) },
  );
  harness.script(
    (req, ctx) => {
      // The head moved while beta was parked; the first turn merges it
      // and asks for the conflict to be settled in this turn.
      fs.writeFileSync(
        path.join(req.cwd!, "clash.txt"),
        "beta\nzeta\n",
        "utf8",
      );
      fs.writeFileSync(path.join(req.cwd!, "beta.txt"), "beta\n", "utf8");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "beta resolved the clash",
          changeSummary: "resolve clash",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "beta", step: "implement" }) },
  );
}

/** Scripts zeta's implement turn and both approvals. */
export function scriptZetaAndReviews(harness: FakeHarness): void {
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "zeta.txt"), "zeta\n", "utf8");
      fs.writeFileSync(path.join(req.cwd!, "clash.txt"), "zeta\n", "utf8");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "zeta implemented",
          changeSummary: "add zeta and clash",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug: "zeta", step: "implement" }) },
  );
  const approve: FakeTurnHandler = (req, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "approved",
        verdict: "approve",
        changeSummary: "approve change",
      }),
    );
    return fakeTurnResult(req);
  };
  harness.script(approve, { when: whenTurn({ step: "review" }) });
  harness.script(approve, { when: whenTurn({ step: "review" }) });
  harness.script(approve, { when: whenTurn({ step: "review" }) });
}

/** Scripts the PM's amend of beta and records the head it ran against. */
export function scriptMovedHeadAmend(
  harness: FakeHarness,
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  onHead: (head: string) => void,
): void {
  scriptStallTurn(harness, runtime, (req, ctx) => {
    onHead(repo.git(["rev-parse", "factory/demo"]).stdout.trim());
    bumpRevision(runtime, "beta");
    ctx.writeOutcome(
      outcome({
        summary: "amend beta",
        stallRoutes: [
          {
            slug: "beta",
            action: "amend",
            reason: "the kept clash resolution is worth keeping",
          },
        ],
      }),
    );
    return fakeTurnResult(req);
  });
}

/** Asserts the amended turn merged the head and resolved the clash in-turn. */
export function expectMovedHeadAmend(
  records: Awaited<ReturnType<KernelRuntime["store"]["listRecords"]>>,
  state: ReturnType<typeof derive>,
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  headAtAmend: string,
): void {
  expect(state.tasks.zeta!.status).toBe("merged");
  expect(state.tasks.beta!.status).toBe("merged");
  // The amended turn merged the head before it ran and judged the range
  // from that head.
  const amended = records
    .filter(
      (r) =>
        r.slug === "beta" &&
        r.step === "implement" &&
        r.actor === "agent" &&
        r.revision === 1,
    )
    .at(-1)!;
  expect(amended.base).toBe(headAtAmend);
  // The conflict was resolved in the turn, never parked.
  expect(
    records.some(
      (r) =>
        r.slug === "beta" &&
        r.step === "park" &&
        r.cause?.kind === "base-conflict",
    ),
  ).toBe(false);
  expect(repo.git(["show", "factory/demo:clash.txt"]).stdout.trim()).toBe(
    "beta\nzeta",
  );
}
