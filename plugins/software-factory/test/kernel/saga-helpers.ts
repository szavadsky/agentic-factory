/**
 * The depth-2 saga fixture shared by the saga tests: the two-epic plans, the
 * scripted task turns, and the pass/steer/chain assertions. Turn-record and
 * pack readers live in saga-turns.ts.
 */

import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import {
  type FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import { PLAN_REVIEW_STEP } from "../../src/kernel/plan-review.js";
import type { createFolderStore } from "../../src/kernel/store.js";
import { type makeGoal, stateOf, storeOf } from "./e2e-helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  epicOf,
  iterationOf,
  passOf,
  readPack,
  stepOf,
  turnRecord,
} from "./saga-turns.js";
import { outcome } from "./test-env.js";

export const SAGA_PROCESS = "hierarchy:\n  depth: 2\n";

export const GOAL_PLAN = `# Milestone 1

## Architect register

- epic \`alpha\` | architect \`subarchitect\` | plan \`epics/alpha.md\` | scope \`alpha.txt\` | opened i1 | active
- epic \`beta\` | architect \`subarchitect\` | plan \`epics/beta.md\` | scope \`beta.txt\` | opened i1 | active
`;

export const ALPHA_PLAN = `# Epic alpha

## Milestone 1

- \`alpha.build\` — create alpha.txt.
  - done: alpha.txt exists.
`;

export const BETA_PLAN = `# Epic beta

## Milestone 1

- \`beta.build\` — create beta.txt.
  - done: beta.txt exists.
`;

export function epicTask(slug: string, epic: string, file: string): string {
  return [
    "---",
    `slug: ${slug}`,
    `title: Create ${file}`,
    "kind: development",
    "flow: implement-review",
    "deps: []",
    `scope: [${file}]`,
    `epic: ${epic}`,
    "source: plan",
    "---",
    "",
    `Create ${file}.`,
    "",
    `Done when: ${file} exists.`,
    "",
  ].join("\n");
}

/** A turn that writes the task's file; `before` posts any steer it must drop. */
export function implementer(
  file: string,
  before?: () => void | Promise<void>,
): FakeTurnHandler {
  return async (req, ctx) => {
    await before?.();
    fs.writeFileSync(path.join(req.cwd!, file), `${file}\n`, "utf8");
    const msg = `${file} created`;
    ctx.writeOutcome(
      outcome({
        summary: msg,
        changeSummary: msg,
        ending: { ending: "integrate" },
      }),
    );
    return fakeTurnResult(req);
  };
}

export function approver(summary = "approved"): FakeTurnHandler {
  const patch = {
    summary,
    verdict: "approve",
    changeSummary: summary,
    ending: { ending: "integrate" },
  };
  return (req, ctx) => {
    ctx.writeOutcome(outcome(patch));
    return fakeTurnResult(req);
  };
}

/** The two-epic goal the pass-order test drives through first, middle and done. */
export interface SagaPassCtx {
  goal: ReturnType<typeof makeGoal>;
  planPath: string;
  alphaPlan: string;
  betaPlan: string;
  harness: FakeHarness;
}

export const STEER = "steer-alpha";
export const STEER_TEXT = "hold alpha's interface steady";

/**
 * The plan a plan-review turn read: its record names the plan's owner (an epic,
 * or no architect for the goal plan). The saga fixture files epic plans at
 * `epics/<epic>.md` and the goal plan at `plan.md`.
 */
export function reviewedPlan(
  req: Parameters<FakeTurnHandler>[0],
  goalDir: string,
): string {
  const epic = turnRecord(req).architect;
  return epic
    ? path.join(goalDir, "epics", `${epic}.md`)
    : path.join(goalDir, "plan.md");
}

/** The pass records of one iteration, in record order. */
export function passTrace(
  records: Awaited<
    ReturnType<ReturnType<typeof createFolderStore>["listRecords"]>
  >,
  iteration: number,
): string[] {
  return records
    .filter(
      (record) =>
        record.iteration === iteration &&
        (record.step === "plancheck" ||
          record.step === "subarchitect" ||
          record.step === "architect"),
    )
    .sort((a, b) => a.seq - b.seq)
    .map((record) => {
      if (record.step === "plancheck")
        return `check:${record.architect ?? "goal"}`;
      if (record.step === "subarchitect")
        return `subarchitect:${record.architect}`;
      return "top";
    });
}

/** Plan reviews of one iteration, in the order they ran. */
export function reviewOrder(
  harness: FakeHarness,
  iteration: number,
  goalDir: string,
): string[] {
  return harness.calls
    .filter(
      (call) =>
        fakeTurnIdentity(call).step === PLAN_REVIEW_STEP &&
        fakeTurnIdentity(call).record.includes(`-i${iteration}-`),
    )
    .map((call) => path.basename(reviewedPlan(call, goalDir)));
}

/** The epics the direction pass actually consulted in one iteration. */
export function directionEpics(
  harness: FakeHarness,
  iteration: number,
): string[] {
  return harness.calls
    .filter(
      (call) =>
        fakeTurnIdentity(call).record.includes(`-i${iteration}-`) &&
        passOf(call) === "direction",
    )
    .map((call) => epicOf(call) ?? "");
}

/** Each epic plan became a task of its own epic; the top PM filed none. */
export function expectScopedTasks(goal: ReturnType<typeof makeGoal>): void {
  for (const [slug, epic] of [
    ["alpha.build", "alpha"],
    ["beta.build", "beta"],
  ] as const) {
    const text = fs.readFileSync(
      path.join(goal.tasksDir, `${slug}.md`),
      "utf8",
    );
    expect(text).toContain(`epic: ${epic}`);
  }
}

/** Each PM turn records the architect it derives for; the top records none. */
export async function expectPmScopes(
  goal: ReturnType<typeof makeGoal>,
): Promise<void> {
  const store = storeOf(goal);
  const pms = (await store.listRecords()).filter(
    (record) => record.step === "pm",
  );
  expect(pms.some((record) => record.architect === "alpha")).toBe(true);
  expect(pms.some((record) => record.architect === "beta")).toBe(true);
  expect(pms.some((record) => record.architect === undefined)).toBe(true);
}

/** Alpha's middle-iteration report turn, which alone carries the answered steer. */
function isAlphaI2Report(req: Parameters<FakeTurnHandler>[0]): boolean {
  const turn = turnRecord(req);
  return (
    turn.step === "subarchitect" &&
    turn.architect === "alpha" &&
    turn.iteration === 2 &&
    passOf(req) === "report"
  );
}

/** The epic steer's only PM and architect are alpha's; the top and beta never see it. */
export function expectSteerIsolated(ctx: SagaPassCtx): void {
  const steerTurns = ctx.harness.calls.filter(
    (call) =>
      stepOf(call) === "pm" && promptWithFolder(call).includes(STEER_TEXT),
  );
  expect(steerTurns.length).toBeGreaterThan(0);
  for (const call of steerTurns) expect(epicOf(call)).toBe("alpha");
  const alphaReport = ctx.harness.calls.find((call) => isAlphaI2Report(call));
  if (!alphaReport) throw new Error("alpha's report turn did not run");
  expect(readPack(alphaReport)).toContain(STEER);
  expect(
    fs.readFileSync(
      path.join(ctx.goal.goalDir, "mailbox/outbox", `steer-${STEER}.md`),
      "utf8",
    ),
  ).toContain("alpha will hold");
  expect(
    fs.existsSync(path.join(ctx.goal.goalDir, "mailbox/inbox", `${STEER}.md`)),
  ).toBe(false);
  // Every later consult and PM turn runs without the answered steer.
  for (const call of ctx.harness.calls) {
    if (!["pm", "subarchitect", "architect"].includes(stepOf(call))) continue;
    if (iterationOf(call).includes("-i1-")) continue;
    if (isAlphaI2Report(call)) continue;
    expect(promptWithFolder(call)).not.toContain(STEER_TEXT);
  }
}

export const ALPHA_RISK = "alpha task concern: the timeout path has no owner";
export const BETA_RISK = "beta task concern: cache keys can collide";
export const ALPHA_BRIEF =
  "alpha brief: the timeout path needs a goal-level decision";

/** The PM's forward marks: bare holds that refer the named concerns upward. */
export function forwardHolds(
  goal: ReturnType<typeof makeGoal>,
  ids: readonly string[],
): void {
  const dir = holdsDir(storeOf(goal));
  fs.mkdirSync(dir, { recursive: true });
  for (const id of ids)
    fs.writeFileSync(
      path.join(dir, `${id}.yaml`),
      yaml.stringify({ slugs: [], goal: false }),
      "utf8",
    );
}

/** Both epics' task implement/approve turns, each carrying its risk concern. */
export function scriptConcernTasks(harness: FakeHarness): void {
  for (const [epic, slug, file, risk] of [
    ["alpha", "alpha.build", "alpha.txt", ALPHA_RISK],
    ["beta", "beta.build", "beta.txt", BETA_RISK],
  ] as const) {
    harness.script(
      (req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, file), `${file}\n`, "utf8");
        ctx.writeOutcome(
          outcome({
            summary: `${file} created`,
            changeSummary: file,
            ending: { ending: "integrate" },
            concerns: [
              {
                kind: "risk",
                text: risk,
                evidence: `${file}:1`,
              },
            ],
          }),
        );
        return fakeTurnResult(req);
      },
      {
        when: (req) =>
          fakeTurnIdentity(req).slug === slug &&
          fakeTurnIdentity(req).step === "implement",
      },
    );
    harness.script(approver(`${epic} is correct`), {
      when: (req) =>
        fakeTurnIdentity(req).slug === slug &&
        fakeTurnIdentity(req).step === "review",
    });
  }
}

/** Each subarchitect wrote its iteration's status summary; beta has none in i2. */
export function expectBoundarySummaries(
  goal: ReturnType<typeof makeGoal>,
): void {
  const summaryPath = (iteration: number, epic: string): string =>
    path.join(goal.goalDir, `iterations/${iteration}/epics/${epic}/summary.md`);
  const alphaSummary = fs.readFileSync(summaryPath(1, "alpha"), "utf8");
  expect(alphaSummary).toContain("epic alpha planned");
  expect(alphaSummary).toContain("decision: continue");
  expect(alphaSummary).toContain("merged (1)");
  expect(fs.existsSync(summaryPath(1, "beta"))).toBe(true);
  expect(fs.readFileSync(summaryPath(1, "beta"), "utf8")).toContain(
    "decision: done",
  );
  expect(fs.existsSync(summaryPath(2, "beta"))).toBe(false);
  const alphaSecond = fs.readFileSync(summaryPath(2, "alpha"), "utf8");
  expect(alphaSecond).toContain("epic alpha reviewed");
}

/** The task concerns reached exactly one pack: their own epic's. */
export function expectChainPacks(
  goal: ReturnType<typeof makeGoal>,
  topDonePack: string,
): void {
  const alphaDir = path.join(goal.goalDir, "iterations/2/epics/alpha");
  const alphaPack = fs.readFileSync(
    path.join(alphaDir, "context-pack.md"),
    "utf8",
  );
  // The report turn's pack showed the task concern and that turn settled it;
  // the direction consult then rewrote this path without it.
  expect(alphaPack).not.toContain(ALPHA_RISK);
  expect(alphaPack).not.toContain(BETA_RISK);
  const alphaData = fs.readFileSync(
    path.join(alphaDir, "context-data.json"),
    "utf8",
  );
  expect(alphaData).not.toContain(ALPHA_RISK);
  expect(alphaData).not.toContain(BETA_RISK);
  // Beta sat the middle iteration out as done, so its concern only reaches
  // the pack of the last iteration, which consults every epic.
  const betaDir = path.join(goal.goalDir, "iterations/3/epics/beta");
  const betaPack = fs.readFileSync(
    path.join(betaDir, "context-pack.md"),
    "utf8",
  );
  expect(betaPack).toContain("(#forwarded)");
  expect(betaPack).not.toContain(ALPHA_RISK);
  expect(betaPack).toContain(BETA_RISK);
  const betaData = fs.readFileSync(
    path.join(betaDir, "context-data.json"),
    "utf8",
  );
  expect(betaData).toContain(BETA_RISK);
  expect(betaData).not.toContain(ALPHA_RISK);
  expect(topDonePack).not.toContain(BETA_RISK);
}

/** The goal and both epics ended done, with both tasks merged. */
export async function expectChainState(
  goal: ReturnType<typeof makeGoal>,
): Promise<void> {
  const store = storeOf(goal);
  const records = await store.listRecords();
  const state = await stateOf(goal.goalDir);
  expect(state.goal).toBe("done");
  expect(state.epics.alpha?.done).toBe(true);
  expect(state.epics.beta?.done).toBe(true);
  expect(state.tasks["alpha.build"]?.status).toBe("merged");
  expect(state.tasks["beta.build"]?.status).toBe("merged");
  expect(
    records.filter(
      (record) => record.step === "subarchitect" && record.iteration === 2,
    ),
  ).toHaveLength(2);
}
