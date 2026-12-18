/**
 * The depth-2 saga fixture shared by the saga tests: the two-epic register and
 * plans, the task/plan turn shapes, and the prompt readers the assertions use.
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
import type { LiveAgents, SubagentInfo } from "../../src/harness/types.js";
import { PLAN_REVIEW_STEP } from "../../src/kernel/plan-review.js";
import type { createFolderStore } from "../../src/kernel/store.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import { makeGoal, stateOf, storeOf } from "./e2e-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithMap } from "./turn-map-helpers.js";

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
    ctx.writeOutcome(outcome({ summary: msg, changeSummary: msg }));
    return fakeTurnResult(req);
  };
}

export function approver(summary = "approved"): FakeTurnHandler {
  const patch = { summary, verdict: "approve", changeSummary: summary };
  return (req, ctx) => {
    ctx.writeOutcome(outcome(patch));
    return fakeTurnResult(req);
  };
}

function stepOf(req: Parameters<FakeTurnHandler>[0]): string {
  return fakeTurnIdentity(req).step ?? "";
}

export function iterationOf(req: Parameters<FakeTurnHandler>[0]): string {
  return fakeTurnIdentity(req).record;
}

/** The record a turn runs in, read from its outcome path and started.yaml. */
export interface TurnRecord {
  dir: string;
  seq: number;
  iteration: number;
  step: string;
  architect?: string;
}

/** The record directory a turn's outcome path sits in. */
function recordDirOf(req: Parameters<FakeTurnHandler>[0]): string {
  const id = fakeTurnIdentity(req);
  if (!id.record || !req.outcomePath)
    throw new Error("turn carries no record directory");
  let dir = path.dirname(req.outcomePath);
  while (path.basename(dir) !== id.record) {
    const parent = path.dirname(dir);
    if (parent === dir)
      throw new Error(`no record directory for ${req.outcomePath}`);
    dir = parent;
  }
  return dir;
}

/** The turn's record identity: the directory name plus its started.yaml. */
export function turnRecord(req: Parameters<FakeTurnHandler>[0]): TurnRecord {
  const dir = recordDirOf(req);
  const name = path.basename(dir);
  const started = yaml.parse(
    fs.readFileSync(path.join(dir, "started.yaml"), "utf8"),
  ) as { step?: string; architect?: string };
  return {
    dir,
    seq: Number(name.slice(0, 5)),
    iteration: Number(/-i(\d+)-/.exec(name)?.[1] ?? 0),
    step: started.step ?? "",
    architect: started.architect,
  };
}

/** The epic a turn runs for, from its record; the top architect records none. */
export function epicOf(
  req: Parameters<FakeTurnHandler>[0],
): string | undefined {
  return turnRecord(req).architect;
}

/** A PM turn's scope: its epic, or `goal` for the top PM; undefined off a PM turn. */
export function pmScope(
  req: Parameters<FakeTurnHandler>[0],
): string | undefined {
  const turn = turnRecord(req);
  if (turn.step !== "pm") return undefined;
  return turn.architect ?? "goal";
}

/**
 * The saga pass a subarchitect turn runs: the bottom-up report pass runs before
 * the iteration's top architect turn, the top-down direction pass after it.
 * Read from the records on disk, so no prompt wording is involved.
 */
export function passOf(req: Parameters<FakeTurnHandler>[0]): string {
  const turn = turnRecord(req);
  if (turn.step !== "subarchitect") return "";
  const top = fs
    .readdirSync(path.dirname(turn.dir))
    .map((name) => /^(\d{5})-i(\d+)-architect-r\d+$/.exec(name))
    .filter(
      (match): match is RegExpExecArray =>
        match !== null && Number(match[2]) === turn.iteration,
    )
    .map((match) => Number(match[1]));
  if (top.length === 0) return "report";
  return turn.seq > Math.max(...top) ? "direction" : "report";
}

export function epicTurn(
  req: Parameters<FakeTurnHandler>[0],
  iteration: string,
  epic: string,
  pass: "report" | "direction",
): boolean {
  return (
    iterationOf(req).includes(iteration) &&
    epicOf(req) === epic &&
    passOf(req) === pass
  );
}

/** The context pack a rendered turn names. */
export function packOf(prompt: string): string {
  const match = /- context pack: `([^`]+)`/.exec(prompt);
  if (!match?.[1]) throw new Error("turn prompt names no context pack");
  return match[1];
}

/** The pack a turn was pointed at, read from disk. */
export function readPack(req: Parameters<FakeTurnHandler>[0]): string {
  return fs.readFileSync(packOf(promptWithMap(req)), "utf8");
}

/** The context data beside the pack a turn was pointed at, read from disk. */
export function readPackData(req: Parameters<FakeTurnHandler>[0]): string {
  return fs.readFileSync(
    packOf(promptWithMap(req)).replace(
      /context-pack\.md$/,
      "context-data.json",
    ),
    "utf8",
  );
}

/** The outcome path a steered consult names. */
export function steeredOutcome(prompt: string): string {
  const match = /- File `([^`]+)`: one YAML outcome per turn/.exec(prompt);
  if (!match?.[1]) throw new Error("steered consult names no outcome path");
  return match[1];
}

/** Drops an epic-scoped steer into the inbox as a writer would. */
export function writeEpicSteer(
  goalDir: string,
  id: string,
  epic: string,
  text: string,
): void {
  const inbox = path.join(goalDir, "mailbox/inbox");
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(
    path.join(inbox, `${id}.md`),
    `---\nepic: ${epic}\n---\n\n${text}.\n`,
    "utf8",
  );
}

/** What the live-child monitor exposes to the tests. */
export interface SagaIrcState {
  childLive: boolean;
  polls: number;
  childSteer: ((id: string, message: string) => void) | undefined;
  steers: Array<{ id: string; message: string }>;
  /** When set, every later registry read throws this message. */
  listFailure?: string;
}

/** The steered child's own spawns, dot-qualified under its registry name. */
function ircChildSpawns(betaFile: string): SubagentInfo[] {
  const dir = betaFile.replace(/\.jsonl$/, "");
  return [
    {
      id: "epic-beta.scout",
      agent: "scout",
      status: "completed",
      sessionFile: path.join(dir, "epic-beta.scout.jsonl"),
    },
    {
      id: "epic-beta.task",
      agent: "task",
      status: "completed",
      sessionFile: path.join(dir, "epic-beta.task.jsonl"),
    },
    // A grandchild is not this subarchitect's spawn and must never be
    // flattened into its consult record.
    {
      id: "epic-beta.scout.task",
      agent: "task",
      status: "completed",
      sessionFile: path.join(
        dir,
        "epic-beta.scout",
        "epic-beta.scout.task.jsonl",
      ),
    },
  ];
}

/** Writes one child transcript with the session header omp records for it. */
function writeChildTranscript(
  sessionFile: string,
  name: string,
  agent: string,
  nested = "",
): string {
  const dir = path.join(sessionFile.replace(/\.jsonl$/, ""), nested);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(
    file,
    `${[
      JSON.stringify({
        type: "session",
        version: 3,
        id: `session-${name}`,
        parentSession: sessionFile,
      }),
      JSON.stringify({ type: "session_init", agent }),
    ].join("\n")}\n`,
    "utf8",
  );
  return file;
}

/** Beta child transcript fixtures (including nested grandchildren). */
export function writeBetaTranscripts(sessionFile: string): void {
  writeChildTranscript(sessionFile, "epic-beta.scout", "scout");
  writeChildTranscript(sessionFile, "epic-beta.task", "task");
  writeChildTranscript(sessionFile, "epic-beta.extra", "scout");
  writeChildTranscript(
    sessionFile,
    "epic-beta.extra.task",
    "task",
    "epic-beta.scout",
  );
}

/** The live child registry: first poll before admission, then steerable. */
export function ircLiveAgents(
  state: SagaIrcState,
  childFiles: { alpha: string; beta: string },
): LiveAgents {
  return {
    // The first poll answers before the children are admitted, so the monitor
    // exercises the retry the probe saw ("Subagent not running").
    list: async () => {
      if (state.listFailure) throw new Error(state.listFailure);
      state.polls += 1;
      if (!state.childLive || state.polls <= 1) return [];
      const direct = (["alpha", "beta"] as const).map((epic) => ({
        id: `epic-${epic}`,
        agent: "subarchitect",
        status: "running",
        sessionFile: childFiles[epic],
      }));
      const spawned = state.steers.some((steer) => steer.id === "epic-beta")
        ? ircChildSpawns(childFiles.beta)
        : [];
      return [...direct, ...spawned];
    },
    steer: async (id, message) => {
      if (!state.childLive) throw new Error(`Subagent not running: ${id}`);
      state.steers.push({ id, message });
      state.childSteer?.(id, message);
    },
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
    (call) => stepOf(call) === "pm" && promptWithMap(call).includes(STEER_TEXT),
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
    expect(promptWithMap(call)).not.toContain(STEER_TEXT);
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
            concerns: [
              {
                kind: "risk",
                calibration: "architect",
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
