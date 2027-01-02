/** Concern fixtures and fake turns shared by the concern tests. */

import fs from "node:fs";
import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import { TECH_LEAD_STEP } from "../../src/kernel/plan-check.js";
import { runStallPm } from "../../src/kernel/pm.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { KernelRuntime, StepRecord } from "../../src/kernel/types.js";
import { cause, rec, task } from "./helpers.js";
import {
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { writeHold, writePlan } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

/** The open concern a task turn leaves behind, as `openConcerns` reads it. */
export const CONCERN_TEXT = "the retry window drops head names";
export const CONCERN_ID = recordedConcernId({
  kind: "risk",
  text: CONCERN_TEXT,
});

/** One task turn raising a non-FYI concern the wave-end turn must judge. */
export async function recordConcern(
  runtime: KernelRuntime,
  slug: string,
): Promise<StepRecord> {
  return runtime.store.appendRecord(
    { iteration: 1, slug, step: "implement", round: 1, actor: "agent" },
    {
      ok: true,
      outcome: {
        ending: { ending: "integrate" },
        summary: `${slug} shipped with a risk`,
        concerns: [{ kind: "risk", text: CONCERN_TEXT }],
        forward: [],
      },
    },
  );
}

/** One task turn raising the given risk; its id is `recordedConcernId({ kind: "risk", text })`. */
export async function recordRisk(
  runtime: KernelRuntime,
  slug: string,
  text: string,
): Promise<StepRecord> {
  return runtime.store.appendRecord(
    { iteration: 1, slug, step: "implement", round: 1, actor: "agent" },
    {
      ok: true,
      outcome: {
        ending: { ending: "integrate" },
        summary: `${slug} shipped with a risk`,
        concerns: [{ kind: "risk", text }],
        forward: [],
      },
    },
  );
}

/** One reviewer turn answering at the task's current revision so raised concerns clear the filter. */
export async function recordReviewAnswer(
  runtime: KernelRuntime,
  slug: string,
  verdict: "approve" | "changes" = "approve",
  revision = 0,
): Promise<StepRecord> {
  return runtime.store.appendRecord(
    {
      iteration: 1,
      slug,
      step: "review",
      round: 1,
      revision,
      actor: "agent",
    },
    {
      ok: true,
      outcome: {
        ending: { ending: "integrate" },
        summary: `${slug} review ${verdict}`,
        verdict,
        ...(verdict === "changes" ? { findings: ["address finding"] } : {}),
        concerns: [],
        forward: [],
      },
    },
  );
}

/** One record raising concerns, for funnel unit tests. */
export function raisedRecord(
  seq: number,
  slug: string,
  ...concerns: object[]
): StepRecord {
  return rec(seq, {
    slug,
    outcome: {
      ending: { ending: "integrate" },
      summary: "x",
      concerns,
      forward: [],
    } as never,
  });
}

/** One tech lead record reopening a concern, for funnel unit tests. */
export function reopenedRecord(seq: number, id: string): StepRecord {
  return rec(seq, {
    slug: undefined,
    step: TECH_LEAD_STEP,
    outcome: {
      status: "done",
      summary: "x",
      concerns: [],
      forward: [],
      planCheck: {
        verdict: "architect",
        evidence: [],
        followUps: [],
        concerns: [{ id, action: "reopen", reason: "the PM mark is wrong" }],
      },
    } as never,
  });
}

/** The wave-end fixture: one undecided park, two tasks, one open concern. */
export async function stallWithConcern() {
  const { repo, goal } = setupFlowRepo({});
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  writePlan(runtime);
  for (const slug of ["alpha", "gamma"]) {
    await writeTask(
      runtime,
      task(slug, {
        scope: [`${slug}.txt`],
        body: `Do ${slug}.\nDone when: ${slug} works.`,
      }),
    );
  }
  await runtime.store.appendRecord(
    scriptMeta(1, "park", { slug: "alpha", round: 1 }),
    { ok: true, cause: cause("blocked: alpha stuck") },
  );
  await recordConcern(runtime, "alpha");
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  return { repo, runtime, harness, state };
}

/** The detail of the recorded `pm-validate` refusal containing `needle`; throws when none was recorded. */
export async function pmRefusal(
  runtime: KernelRuntime,
  needle: string,
): Promise<string> {
  const record = (await runtime.store.listRecords()).find(
    (rec) => rec.step === "pm-validate" && rec.cause?.detail.includes(needle),
  );
  if (!record?.cause) {
    throw new Error(`no pm-validate refusal containing "${needle}"`);
  }
  return record.cause.detail;
}

/** Runs a two-rung concern turn on the fixture, writing the holds `writeRung` names and returning the retry prompt and first-rung mark fate. */
export async function runConcernLadder(
  fixture: Awaited<ReturnType<typeof stallWithConcern>>,
  writeRung: (runtime: KernelRuntime, rung: number) => void,
): Promise<{
  calls: number;
  retryPrompt: string;
  markSurvived: boolean;
  result: Awaited<ReturnType<typeof runStallPm>>;
}> {
  const { runtime, harness, state } = fixture;
  const holdPath = path.join(holdsDir(runtime.store), `${CONCERN_ID}.yaml`);
  let calls = 0;
  let retryPrompt = "";
  let markSurvived = true;
  harness.script(
    (req, ctx) => {
      calls += 1;
      if (calls > 1) {
        retryPrompt = promptWithFolder(req);
        markSurvived = fs.existsSync(holdPath);
      }
      writeRung(runtime, calls);
      ctx.writeOutcome(
        outcome({
          summary: `pm rung ${calls}`,
          stallRoutes: [
            { slug: "alpha", action: "leave", reason: "needs a ruling" },
          ],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }), fallback: true },
  );
  const result = await runStallPm(runtime, {
    iteration: 1,
    state,
    slugs: ["alpha"],
    cwd: runtime.paths.goalCheckout,
  });
  return { calls, retryPrompt, markSurvived, result };
}

/** A PM turn that routes the park to the architect and marks the concern: the given hold, or an empty forward hold. */
export function stallLeave(
  runtime: KernelRuntime,
  mark: { id: string; slugs: string[] } = { id: CONCERN_ID, slugs: [] },
): FakeTurnHandler {
  return (req, ctx) => {
    writeHold(runtime, mark.id, mark.slugs);
    ctx.writeOutcome(
      outcome({
        summary: "left alpha for the architect",
        stallRoutes: [
          { slug: "alpha", action: "leave", reason: "needs a ruling" },
        ],
      }),
    );
    return fakeTurnResult(req);
  };
}

/** One wave-end PM turn on the fixture's undecided park. */
export async function runStall(
  runtime: KernelRuntime,
  state: Awaited<ReturnType<typeof stallWithConcern>>["state"],
) {
  return runStallPm(runtime, {
    iteration: 1,
    state,
    slugs: ["alpha"],
    cwd: runtime.paths.goalCheckout,
  });
}

/** Scripts one task's implement and review turns for the fake harness. */
export function scriptTask(harness: FakeHarness, slug: string): void {
  harness.script(
    (req, ctx) => {
      fs.writeFileSync(
        path.join(req.cwd!, `${slug}.txt`),
        `${slug}.txt\n`,
        "utf8",
      );
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: `${slug} implemented`,
          changeSummary: `${slug} implemented`,
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug, step: "implement" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: `${slug} approved`,
          verdict: "approve",
          changeSummary: `${slug} approved`,
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug, step: "review" }) },
  );
}

/** Every task's status in slug order, as one comparable list. */
export async function mergedStatuses(
  runtime: KernelRuntime,
): Promise<string[]> {
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  return Object.entries(state.tasks)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([slug, entry]) => `${slug}:${entry.status}`);
}
