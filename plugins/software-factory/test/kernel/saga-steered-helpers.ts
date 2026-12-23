/**
 * The steered-launch assertions shared by the saga steered test: the hosted
 * snapshots, first-consult records, beta-only steering, consult transcripts
 * and the held-back epic.
 */
import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { parseArchitectRegister } from "../../src/kernel/register.js";
import { type makeGoal, stateOf, storeOf } from "./e2e-helpers.js";
import { ALPHA_PLAN } from "./saga-helpers.js";
import type { SagaIrcState } from "./saga-irc.js";
import { passOf, iterationOf as recordOf, turnRecord } from "./saga-turns.js";
import { outcome } from "./test-env.js";

export const STEER = "steer-beta";
export const STEER_TEXT = "hold beta's interface steady";

/** The steered launch's snapshots: one per hosted iteration. */
export interface SteeredCtx {
  goal: ReturnType<typeof makeGoal>;
  alphaPlan: string;
  betaPlan: string;
  childFile: string;
  alphaChildFile: string;
  harness: FakeHarness;
  live: SagaIrcState;
  steerSnaps: Record<number, string[]>;
  alphaPreI3: string;
  betaPreI3: string;
  alphaPreI4: string;
  betaPreI4: string;
  compactionsI2: string[];
}

/** Each iteration hosted exactly the epics its outcome involved. */
export function expectSteeredHosts(ctx: SteeredCtx): void {
  expect(ctx.steerSnaps[1]).toEqual(["epic-alpha", "epic-beta"]);
  expect(ctx.steerSnaps[2]).toEqual(["epic-beta"]);
  expect(ctx.steerSnaps[3]).toEqual([]);
  expect(ctx.live.steers.map((steer) => steer.id)).toEqual([
    "epic-alpha",
    "epic-beta",
  ]);
  // The hosted consult renders outside the agent turn: it still names its
  // outcome example by path.
  for (const { message } of ctx.live.steers) {
    expect(message).toMatch(/Example: `[^`]+outcome_schema\.md`/);
  }
  // The empty consult list hosted nothing: no host turn and no child writes.
  expect(
    ctx.harness.calls.some((call) =>
      recordOf(call).includes("-i3-subarchitecthost-"),
    ),
  ).toBe(false);
  expect(
    ctx.harness.calls
      .filter((call) => recordOf(call).includes("-i3-subarchitect-"))
      .map((call) => passOf(call)),
  ).toEqual(["report", "report", "report"]);
  expect(ctx.alphaPreI4).toBe(ctx.alphaPreI3);
  expect(ctx.betaPreI4).toBe(ctx.betaPreI3);
  expect(fs.readFileSync(ctx.alphaPlan, "utf8")).toContain("child review");
  expect(fs.readFileSync(ctx.betaPlan, "utf8")).toContain("child review");
}

/** Both first consults ran steered: the children opened both epic plans. */
export async function expectFirstSteered(ctx: SteeredCtx): Promise<void> {
  expect(
    ctx.harness.calls.filter((call) =>
      recordOf(call).includes("-i1-subarchitect-"),
    ),
  ).toEqual([]);
  expect(
    ctx.harness.calls.some(
      (call) =>
        recordOf(call).includes("-i1-planreview-") &&
        call.prompt.includes("epics/alpha.md"),
    ),
  ).toBe(true);
  // Alpha sat iteration 2 out, so its pre-iteration-3 text is still the
  // first consult's verbatim plan.
  expect(ctx.alphaPreI3).toBe(ALPHA_PLAN);
  const store = storeOf(ctx.goal);
  const records = await store.listRecords();
  const consultsOf = (epic: string) =>
    records.filter(
      (record) =>
        record.iteration === 1 &&
        record.step === "subarchitect" &&
        record.architect === epic,
    );
  expect(consultsOf("alpha").map((r) => r.outcome?.summary)).toEqual([
    "epic alpha planned",
  ]);
  expect(consultsOf("beta").map((r) => r.outcome?.summary)).toEqual([
    "epic beta planned",
  ]);
  expect(consultsOf("alpha")[0]?.session?.id).toBe(ctx.alphaChildFile);
  expect(consultsOf("beta")[0]?.session?.id).toBe(ctx.childFile);
  for (const epic of ["alpha", "beta"] as const) {
    expect(consultsOf(epic)[0]?.session?.compacted).toBe(true);
    expect(
      fs.readFileSync(
        path.join(ctx.goal.goalDir, `iterations/1/epics/${epic}/summary.md`),
        "utf8",
      ),
    ).toContain(`epic ${epic} planned`);
  }
}

/** Only beta ran as a steered child after the iteration-2 outcome. */
export function expectIrcSteered(ctx: SteeredCtx): void {
  const hasReview = (epic: string) =>
    ctx.harness.calls.some(
      (call) =>
        recordOf(call).includes("-i2-planreview-") &&
        turnRecord(call).architect === epic,
    );
  const i2Subarchitects = ctx.harness.calls.filter((call) => {
    const turn = turnRecord(call);
    return (
      recordOf(call).includes("-i2-subarchitect-") &&
      turn.step === "subarchitect" &&
      (turn.architect === "alpha" || turn.architect === "beta")
    );
  });
  expect(i2Subarchitects.map((call) => passOf(call))).toEqual([
    "report",
    "report",
  ]);
  expect(hasReview("beta")).toBe(true);
  expect(hasReview("alpha")).toBe(false);
  expect(ctx.compactionsI2).not.toContain(ctx.alphaChildFile);
  expect(ctx.compactionsI2).toContain(ctx.childFile);
  expect(ctx.alphaPreI3).not.toContain("foreign main write");
  expect(ctx.alphaPreI3).not.toContain("child review");
  expect(ctx.betaPreI3).toContain("child review");
  // Beta's report answered the steer, so later packs stay clean of it.
  expect(
    fs.readFileSync(
      path.join(ctx.goal.goalDir, "mailbox/outbox", `steer-${STEER}.md`),
      "utf8",
    ),
  ).toContain("beta will hold");
  expect(
    fs.existsSync(path.join(ctx.goal.goalDir, "mailbox/inbox", `${STEER}.md`)),
  ).toBe(false);
}

/** Alpha keeps only its report; beta has the report plus the live child consult. */
export async function expectIrcConsultAndState(ctx: SteeredCtx): Promise<void> {
  const store = storeOf(ctx.goal);
  const records = await store.listRecords();
  const consultsOf = (epic: string, iteration = 2) =>
    records.filter(
      (record) =>
        record.iteration === iteration &&
        record.step === "subarchitect" &&
        record.architect === epic,
    );
  const summaryOf = (epic: string) =>
    fs.readFileSync(
      path.join(ctx.goal.goalDir, `iterations/2/epics/${epic}/summary.md`),
      "utf8",
    );
  expect(consultsOf("alpha").map((r) => r.outcome?.summary)).toEqual([
    "alpha reports one open gap",
  ]);
  expect(summaryOf("alpha")).toContain("alpha reports one open gap");
  const betaConsults = consultsOf("beta");
  // One written report before the top turn, one steered child after its outcome.
  expect(betaConsults.map((r) => r.outcome?.summary)).toEqual([
    "beta reports one open gap",
    "epic beta reviewed live",
  ]);
  expect(betaConsults[1]?.session?.id).toBe(ctx.childFile);
  expect(betaConsults[1]?.session?.compacted).toBe(true);
  // Iteration 1 saw the live registry too; its rows dedupe against the transcripts.
  expect(
    consultsOf("beta", 1)
      .at(-1)
      ?.spawns?.map((spawn) => spawn.name),
  ).toEqual(["epic-beta.scout", "epic-beta.task", "epic-beta.extra"]);
  const betaDir = ctx.childFile.replace(/\.jsonl$/, "");
  // The registry listed none of beta's children; the transcripts supplied each.
  expect(betaConsults[1]?.spawns).toEqual([
    {
      name: "epic-beta.extra",
      kind: "scout",
      transcript: path.join(betaDir, "epic-beta.extra.jsonl"),
    },
    {
      name: "epic-beta.scout",
      kind: "scout",
      transcript: path.join(betaDir, "epic-beta.scout.jsonl"),
    },
    {
      name: "epic-beta.task",
      kind: "task",
      transcript: path.join(betaDir, "epic-beta.task.jsonl"),
    },
  ]);
  // The closing registry read failed; the record says so instead of swallowing it.
  expect(betaConsults[1]?.cause).toEqual({
    kind: "note",
    detail: "subagent registry read failed: registry closed",
  });
  expect(betaConsults[0]?.spawns).toBeUndefined();
  expect(betaConsults[0]?.cause).toBeUndefined();
  const alphaI1 = consultsOf("alpha", 1).at(-1); // unreadable dir: note, no spawns
  expect(alphaI1?.cause?.detail).toStartWith("transcript directory unreadable");
  expect(summaryOf("beta")).toContain("epic beta reviewed live");
  const state = await stateOf(ctx.goal.goalDir);
  expect(state.tasks["alpha.build"]?.status).toBe("merged");
  expect(state.tasks["beta.build"]?.status).toBe("merged");
}

/** Iteration 3 reports alpha, beta, and gamma; gamma's report proves its row parsed and closes it. */
export function scriptSteeredI3Reports(ctx: SteeredCtx): void {
  const { harness } = ctx;
  for (const epic of ["alpha", "beta", "gamma"] as const) {
    harness.script(
      (req, turnedCtx) => {
        // A written report compacts its epic's child session, so the
        // iteration-2 compactions are captured before the first one runs.
        if (epic === "alpha")
          ctx.compactionsI2 = harness.compactions.map((ref) => ref.id);
        if (epic === "gamma") {
          fs.mkdirSync(path.join(ctx.goal.goalDir, "epics"), {
            recursive: true,
          });
          fs.writeFileSync(
            path.join(ctx.goal.goalDir, "epics/gamma.md"),
            "# Epic gamma\n\n## Milestone 1\n\n- done.\n",
            "utf8",
          );
        }
        turnedCtx.writeOutcome(
          outcome(
            epic === "gamma"
              ? { summary: "gamma done", decision: "done" }
              : { summary: `${epic} report`, decision: "continue" },
          ),
        );
        return fakeTurnResult(req);
      },
      {
        when: (req) =>
          recordOf(req).includes("-i3-subarchitect-") &&
          turnRecord(req).architect === epic,
      },
    );
  }
}

/** Gamma was registered, reported once, then held from every direction/host. */
export function expectHeldBack(ctx: SteeredCtx): void {
  const register = parseArchitectRegister(
    fs.readFileSync(ctx.goal.planPath, "utf8"),
    { depth: 2, tasks: [], exists: () => true },
  );
  expect(register.epics.map((row) => row.epic).sort()).toEqual([
    "alpha",
    "beta",
    "gamma",
  ]);
  const gammaSub = ctx.harness.calls.filter(
    (call) =>
      fakeTurnIdentity(call).step === "subarchitect" &&
      turnRecord(call).architect === "gamma",
  );
  expect(gammaSub.filter((call) => passOf(call) === "report")).toHaveLength(1);
  expect(gammaSub.filter((call) => passOf(call) === "direction")).toEqual([]);
  const gammaHosts = ctx.harness.calls.filter(
    (call) =>
      fakeTurnIdentity(call).step === "subarchitecthost" &&
      call.prompt.includes("gamma"),
  );
  expect(gammaHosts).toEqual([]);
  expect(fs.existsSync(path.join(ctx.goal.goalDir, "epics/gamma.md"))).toBe(
    true,
  );
}
