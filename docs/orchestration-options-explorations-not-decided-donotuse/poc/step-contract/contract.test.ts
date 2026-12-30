import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import yaml from "yaml";
import { processConfigSchema } from "../../../../plugins/software-factory/src/kernel/config.js";
import { planCheckRouted } from "../../../../plugins/software-factory/src/kernel/boundary-checker.js";
import { reduceTask } from "../../../../plugins/software-factory/src/kernel/derive-task.js";
import { agentSteps } from "../../../../plugins/software-factory/src/kernel/review.js";
import type {
  Outcome,
  StepRecord,
} from "../../../../plugins/software-factory/src/kernel/types.js";
import {
  rec,
  script,
  task,
} from "../../../../plugins/software-factory/test/kernel/helpers.js";
import { type Decision, OUTPUTS, type Turn } from "./contract.js";
import { loadFlows, type Flow, type Step } from "./flow.js";
import {
  apply,
  initial,
  isLastCall,
  type Event,
  type FlowState,
} from "./fold.js";
import { foldFlow, missingFiles, settleWorktree } from "./records.js";

const here = import.meta.dir;
const read = (file: string) =>
  yaml.parse(readFileSync(path.join(here, file), "utf8"));
const config = read("flows.yaml");
const flows = loadFlows(config);
const today = processConfigSchema.parse(
  read("../../../../plugins/software-factory/config/process.yaml"),
);

function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Where the flow stands, e.g. `implement`, `qa!` on a last call, `gates`, `merge`. */
function where(flow: Flow, s: FlowState): string {
  if (s.at !== "turn") return s.at;
  return flow.steps[s.step]!.id + (isLastCall(flow, s) ? "!" : "");
}

const integrate = { ending: "integrate" } as const;
const outcome = (seq: number, patch: Partial<Outcome>): Outcome =>
  ({
    summary: `s${seq}`,
    concerns: [],
    forward: [],
    ending: integrate,
    ...patch,
  }) as Outcome;

const turn = (step: string, decision: Decision, more = {}): Event => ({
  kind: "turn",
  step,
  decision,
  ...more,
});
const pass = { kind: "pass" } as const;
const EVENTS: Record<string, (step: string, tree: string) => Event> = {
  pass: (step) => turn(step, pass),
  edit: (step, tree) => turn(step, pass, { tree }),
  notours: (step) => turn(step, pass, { reason: true }),
  found: (step) => turn(step, { kind: "pass", findings: true }),
  changes: (step) => turn(step, { kind: "changes" }),
  reject: (step) => turn(step, { kind: "end", why: "do-not-integrate" }),
  silent: (step) => ({ kind: "no-outcome", step, evidence: "no outcome" }),
  crash: (step) => ({ kind: "crash", step, evidence: "crash" }),
  green: () => ({ kind: "gates", ok: true }),
  red: () => ({ kind: "gates", ok: false }),
  conflict: () => ({ kind: "conflict", evidence: "conflict" }),
  merged: () => ({ kind: "merge", ok: true }),
  mergeRed: () => ({ kind: "merge", ok: false, red: true }),
  mergeFailed: () => ({ kind: "merge", ok: false }),
};

/** Plays events and returns every position the flow passed through; `edit@a` leaves tree `a`. */
function play(name: string, script: string): string {
  const flow = flows[name]!;
  const s = initial("base");
  const trace = [where(flow, s)];
  for (const word of script.split(" ")) {
    const [event, tree = crypto.randomUUID()] = word.split("@");
    apply(flow, s, EVENTS[event!]!(flow.steps[s.step]?.id ?? "", tree));
    trace.push(where(flow, s));
  }
  return trace.join(" ");
}

/** The steps in a flow's order, without those for trouble. */
const inOrder = (flow: Flow) => flow.steps.slice(0, flow.length);

describe("flows are config", () => {
  test("every package flow has the same steps, aliases and bounds as today", () => {
    for (const [name, def] of Object.entries(today.flows)) {
      const steps = agentSteps(def);
      expect(
        inOrder(flows[name]!).map((s) => [
          s.prompt,
          s.alias,
          s.alternates,
          s.changes?.max,
        ]),
      ).toEqual(
        steps.map((s) => [s.prompt!, s.alias!, s.alternates, s.changeRequests]),
      );
    }
  });

  test("the settler and the conflict step never run on the normal path", () => {
    for (const [name, flow] of Object.entries(flows)) {
      const s = initial("base");
      const ran: string[] = [];
      for (let i = 0; i < 50 && s.at !== "done"; i++) {
        const step = flow.steps[s.step];
        if (s.at === "turn") ran.push(step!.id);
        const event = {
          gates: "green",
          merge: "merged",
          turn: step?.git === "write" ? "edit" : "pass",
        }[s.at as "turn"];
        apply(flow, s, EVENTS[event]!(step?.id ?? "", `t${i}`));
      }
      const expected = inOrder(flow).filter((step) => step.when === undefined);
      expect([name, s.at, ran]).toEqual([
        name,
        "done",
        expected.map((step) => step.id),
      ]);
    }
  });

  test("a flow that cannot work is refused with its name, step and reason", () => {
    const load =
      (flow: unknown[], steps = {}) =>
      () =>
        loadFlows({
          ...config,
          steps: { ...config.steps, ...steps },
          flows: { bad: flow },
        });
    expect(load(["implement", "implement"])).toThrow(
      'flow "bad", step "implement": duplicate step id',
    );
    expect(
      load(["review", { extends: "qa", changes: { to: "review" } }]),
    ).toThrow("cannot write");
    expect(load([{ extends: "implement", changes: { max: 1 } }])).toThrow(
      "goes with an output that judges",
    );
    expect(load(["implement", "check"])).toThrow(
      "needs an earlier step that reports findings",
    );
    expect(load(["nope"])).toThrow('unknown step "nope"');
    expect(load(["loop"], { loop: { extends: "loop" } })).toThrow(
      "extends itself",
    );
    expect(load([{ extends: "review", output: "my-schema" }])).toThrow();
  });
});

describe("one rule per problem", () => {
  const cases: [why: string, flow: string, script: string, trace: string][] = [
    [
      "happy path",
      "implement-review",
      "edit green pass pass merged",
      "implement gates qa review merge done",
    ],
    [
      "QA edits are gated again",
      "implement-review",
      "edit green edit green pass",
      "implement gates qa gates review merge",
    ],
    [
      "the author fixes a red gate first",
      "implement-review",
      "edit red edit green pass",
      "implement gates implement gates qa review",
    ],
    [
      "QA judges what stays red, and a change request gives new tries",
      "implement-review",
      "edit red edit red edit red changes edit red edit green",
      "implement gates implement gates implement gates qa implement gates implement gates qa",
    ],
    [
      "a red the author calls not ours goes to QA without another gate run",
      "implement-review",
      "edit red notours pass pass merged",
      "implement gates implement qa review merge done",
    ],
    [
      "bounded requests, then the last call",
      "noqa",
      "edit green changes edit green changes edit green reject",
      "implement gates review implement gates review implement gates review! ended",
    ],
    [
      "the first repair of a landing merges, the next one is judged again",
      "noqa",
      "edit green pass mergeRed edit red edit green pass merged",
      "implement gates review merge implement gates implement gates review merge done",
    ],
    [
      "a conflict at landing goes to the step config names for it",
      "implement-review",
      "edit green pass pass conflict edit green merged",
      "implement gates qa review merge resolve gates merge done",
    ],
    [
      "a conflict before a turn: the flow goes on where it was",
      "implement-review",
      "edit green conflict edit green pass",
      "implement gates qa resolve gates qa review",
    ],
    [
      "a conflict that keeps coming back too",
      "noqa",
      "edit green pass conflict edit green conflict",
      "implement gates review merge resolve gates merge settle",
    ],
    [
      "the settler accepts a red landing",
      "just-implement",
      "edit red edit red edit red pass merged",
      "implement gates implement gates implement gates settle merge done",
    ],
    [
      "or sends the work back with new tries",
      "just-implement",
      "edit red edit red edit red changes edit red edit green merged",
      "implement gates implement gates implement gates settle implement gates implement gates merge done",
    ],
    [
      "one crash runs the step again, the second wakes the settler",
      "implement-review",
      "crash crash pass edit",
      "implement implement settle implement gates",
    ],
    [
      "a turn that changes nothing and gives no reason wakes the settler",
      "implement-review",
      "pass reject",
      "implement settle ended",
    ],
    [
      "so does a tree the step left before",
      "noqa",
      "edit@a green changes edit@b green changes edit@a",
      "implement gates review implement gates review implement settle",
    ],
    [
      "and a merge that fails for another reason",
      "noqa",
      "edit green pass mergeFailed pass merged",
      "implement gates review merge settle merge done",
    ],
    [
      "nobody decides: held, never parked by the kernel",
      "implement-review",
      "silent silent",
      "implement settle held",
    ],
    [
      "the author may end at any time",
      "implement-review",
      "reject",
      "implement ended",
    ],
    [
      "a request goes to the step config names",
      "ui",
      "pass edit edit green changes edit green",
      "design implement style gates browser style gates browser!",
    ],
  ];
  test.each(cases)("%s", (_why, flow, script, trace) => {
    expect(play(flow, script)).toBe(trace);
  });

  const legs: [why: string, flow: string, script: string, trace: string][] = [
    [
      "the architect answers the second opinion only when it found something",
      "architecture",
      "pass found pass",
      "architect opinion answer done",
    ],
    [
      "no findings, no second turn",
      "architecture",
      "pass pass",
      "architect opinion done",
    ],
    [
      "an opinion that cannot run is skipped",
      "architecture",
      "pass silent",
      "architect opinion done",
    ],
    [
      "an architect that delivers nothing holds the flow, never the task graph",
      "architecture",
      "crash silent",
      "architect architect held",
    ],
    [
      "the plan checker sends work back to the PM, at most twice",
      "plan",
      "pass pass changes pass pass changes pass pass pass",
      "pm tasks plan-check pm tasks plan-check pm tasks plan-check! done",
    ],
    [
      "a plan check that cannot run never reaches the architect",
      "plan",
      "pass pass silent",
      "pm tasks plan-check done",
    ],
  ];
  test.each(legs)("other legs: %s", (_why, flow, script, trace) => {
    expect(play(flow, script)).toBe(trace);
  });

  test("config may give a conflict to the author and a stuck flow to the reviewer", () => {
    const on = { conflict: "implement", stuck: "review" };
    flows.own = loadFlows({ ...config, on }).noqa!;
    const { own } = flows;
    expect([own.steps.length, own.conflict, own.stuck]).toEqual([2, 0, 1]);
    expect(play("own", "edit green pass conflict edit green merged")).toBe(
      "implement gates review merge implement gates merge done",
    );
    expect(play("own", "edit green conflict edit green pass")).toBe(
      "implement gates review implement gates review merge",
    );
    expect(
      play("own", "edit green pass conflict edit green conflict pass merged"),
    ).toBe(
      "implement gates review merge implement gates merge review merge done",
    );
    expect(play("own", "crash crash changes edit green pass")).toBe(
      "implement implement review implement gates review merge",
    );
    expect(play("own", "silent silent")).toBe("implement review held");
    delete flows.own;
  });

  test("several reviewers and one checker, which is skipped without findings", () => {
    const flow = loadFlows({
      ...config,
      flows: {
        panel: [
          "implement",
          "report",
          { extends: "report", id: "report2" },
          "check",
        ],
      },
    });
    flows.panel = flow.panel!;
    expect(play("panel", "edit green pass pass")).toBe(
      "implement gates report report2 merge",
    );
    expect(play("panel", "edit green found pass changes")).toBe(
      "implement gates report report2 check implement",
    );
  });
});

test("random histories: every bound holds and only an agent ends a task", () => {
  let steps = 0;
  const ends: Record<string, number> = {};
  for (let seed = 1; seed <= 20_000; seed++) {
    const next = random(seed);
    const all = Object.values(flows);
    const flow = all[seed % all.length]!;
    const s = initial("base");
    for (
      let i = 0;
      i < 600 && !["done", "ended", "held"].includes(s.at);
      i++, steps++
    ) {
      const step = flow.steps[s.step];
      const p = next();
      let name: string;
      if (s.at === "gates") name = p < 0.6 ? "green" : "red";
      else if (s.at === "merge")
        name =
          p < 0.6
            ? "merged"
            : p < 0.7
              ? "mergeRed"
              : p < 0.75
                ? "mergeFailed"
                : "conflict";
      else if (p < 0.05) name = "silent";
      else if (p < 0.1) name = "crash";
      else if (p < 0.13) name = "reject";
      else if (p < 0.16 && s.step < flow.length) name = "conflict";
      else if (step!.changes && !isLastCall(flow, s) && p < 0.5)
        name = "changes";
      else
        name =
          p < 0.55
            ? "notours"
            : step!.git === "write" && p < 0.95
              ? "edit"
              : "pass";
      apply(
        flow,
        s,
        EVENTS[name]!(
          step?.id ?? "",
          p < 0.6 ? `t${Math.floor(p * 100)}` : `t${steps}`,
        ),
      );
      expect(s.tries).toBeLessThanOrEqual(flow.tries);
      if (s.at === "ended") expect(name).toBe("reject");
      if (s.at === "held" && flow.stuck !== undefined)
        expect([step?.id, ["silent", "crash"].includes(name)]).toEqual([
          "settle",
          true,
        ]);
      if (s.at === "merge")
        expect([s.gatedTree, s.red]).toEqual([s.tree, false]);
      for (const { id, changes } of flow.steps)
        expect(s.asked[id] ?? 0).toBeLessThanOrEqual(changes?.max ?? 0);
    }
    expect(["done", "ended", "held"]).toContain(s.at);
    ends[s.at] = (ends[s.at] ?? 0) + 1;
  }
  console.log(`${steps} events`, ends);
  expect(steps).toBeGreaterThan(100_000);
});

const SETTLER = "stopped-task-settler";

test("against reduceTask: the same position after every record, or a listed difference", () => {
  const met: Record<string, number> = {};
  const differs: Record<string, number> = {};
  let compared = 0;
  for (let seed = 1; seed <= 8_000; seed++) {
    const next = random(seed);
    const names = Object.keys(today.flows);
    const name = names[seed % names.length]!;
    const def = today.flows[name]!;
    const steps = agentSteps(def);
    const { kind, nogit } = Object.values(today.taskTypes).find(
      (t) => t.flow === name,
    )!;
    const file = task("a", { flow: name, kind, nogit });
    // Today's step ids, so both folds read the same records.
    const id = (step: Step, i: number) =>
      i === flows[name]!.stuck ? SETTLER : (steps[i]?.id ?? step.id);
    const flow = {
      ...flows[name]!,
      steps: flows[name]!.steps.map((s, i) => ({ ...s, id: id(s, i) })),
    };
    const records: StepRecord[] = [];
    const left: string[] = [];
    let tree = "t0";
    for (let i = 0; i < 80; i++) {
      const real = reduceTask(file, records, def);
      const mine = foldFlow(flow, records, "t0");
      const phase =
        { checks: "gates", finish: "merge", parked: "ended" }[
          real.phase as string
        ] ?? real.phase;
      const at = mine.at === "turn" ? flow.steps[mine.step]!.id : mine.at;
      const last = records.at(-1);
      if (at !== phase) {
        const why =
          last?.step === "checks" && !last.ok
            ? real.pendingSignal?.kind === "gates"
              ? "first red gate: settler"
              : "red gate: number of tries"
            : last?.cause?.kind === "gates" && real.pendingSignal
              ? "second red merge: settler at once"
              : real.pendingSignal?.kind === "change-requests-exhausted"
                ? "calls count, not requests"
                : at === "held" && phase === "ended"
                  ? "a settler that cannot run: parked, not held"
                  : phase === "ended" && real.settlerCalls > 2
                    ? "settler calls count, not requests"
                    : last?.step === SETTLER && phase === "resolve"
                      ? "after a crashed conflict step: resolve again, not merge again"
                      : kind === "spike" &&
                          mine.problem === "a tree this step left before"
                        ? "a spike repeats by its text, not its tree"
                        : phase === "gates" && mine.tree === mine.gatedTree
                          ? "an unchanged tree is gated again"
                          : real.emptyFixStreak
                            ? "an empty turn: the flow reminds, not the runner"
                            : undefined;
        expect([name, seed, i, at, why === undefined ? phase : at]).toEqual([
          name,
          seed,
          i,
          at,
          at,
        ]);
        differs[why!] = (differs[why!] ?? 0) + 1;
        break;
      }
      compared++;
      if (at === SETTLER)
        met[real.pendingSignal!.kind] =
          (met[real.pendingSignal!.kind] ?? 0) + 1;
      if (at === "resolve") met.resolve = (met.resolve ?? 0) + 1;
      if (["done", "ended"].includes(at)) break;
      const seq = records.length + 1;
      const p = next();
      const round = mine.round;
      if (at === "gates") {
        const ok = p < 0.97;
        records.push(
          script(seq, {
            step: "checks",
            round,
            ok,
            tree,
            checks: [
              { name: "test", ok, summary: ok ? "ok" : "boom" },
            ] as StepRecord["checks"],
          }),
        );
        continue;
      }
      if (at === "merge") {
        const ok = p < 0.6 || real.phase === "finish";
        const cause = p < 0.7 ? "gates" : p < 0.9 ? "conflict" : "merge-failed";
        records.push(
          script(seq, {
            step: real.phase,
            round,
            ok,
            ...(ok
              ? {}
              : { cause: { kind: cause, detail: "d" } as StepRecord["cause"] }),
          }),
        );
        continue;
      }
      const step = flow.steps[mine.step]!;
      if (p < 0.08) {
        records.push(
          rec(seq, {
            step: step.id,
            round,
            ok: false,
            outcome: undefined,
            stop: { kind: "infra", cause: "crash", details: "crash" },
            tree,
          }),
        );
        continue;
      }
      const q = next();
      const asks =
        step.changes !== undefined && !isLastCall(flow, mine) && q < 0.35;
      const stops = q > 0.97;
      const works = step.git === "write" && !asks && !stops;
      const before = tree;
      // An author mostly edits, sometimes changes nothing, sometimes goes back to an old tree.
      const old = left.find((t) => t !== tree);
      if (
        works &&
        step.changes === undefined &&
        q < 0.05 &&
        mine.step < flow.length
      )
        tree = before;
      else if (
        works &&
        step.changes === undefined &&
        q < 0.1 &&
        old &&
        mine.step < flow.length
      )
        tree = old;
      else if (works && (step.changes === undefined || q > 0.7))
        tree = `t${seq}`;
      if (mine.step < flow.length && step.changes === undefined)
        left.push(tree);
      const verdict = def.steps.find((s) => s.id === step.id)?.qa
        ? {
            qa: asks
              ? { verdict: "changes", findings: ["f"] }
              : { verdict: "accept", findings: [] },
          }
        : step.changes
          ? { verdict: asks ? "changes" : "approve" }
          : {};
      const ending = stops
        ? { ending: "no-commit", why: "blocked", note: "n" }
        : integrate;
      records.push(
        rec(seq, {
          step: step.id,
          round,
          ok: true,
          tree,
          commit: tree,
          base: before,
          outcome: outcome(seq, {
            ending,
            ...(stops ? {} : verdict),
          } as Partial<Outcome>),
        }),
      );
    }
  }
  console.log(`${compared} positions equal`, { met, differs });
  expect(compared).toBeGreaterThan(20_000);
});

describe("one check for every leg's output", () => {
  const task = { summary: "s", concerns: [], forward: [], ending: integrate };
  const status = { summary: "s", concerns: [], forward: [], status: "done" };
  const extra = { slug: "ghost", kind: "amend", reason: "r", evidence: "e" };
  const cases: [string, unknown, Turn, string][] = [
    ["implement", { ...task, verdict: "approve" }, {}, "verdict"],
    [
      "implement",
      task,
      { missing: ["design/mockup.html"] },
      "file design/mockup.html is missing",
    ],
    ["review", task, {}, "verdict"],
    [
      "review",
      { ...task, verdict: "changes" },
      { lastCall: true },
      "last call",
    ],
    ["qa", task, {}, "qa"],
    [
      "qa",
      { ...task, qa: { verdict: "changes", findings: ["f"] } },
      { lastCall: true },
      "last call",
    ],
    ["opinion", status, {}, "planReview is required"],
    [
      "plan-check",
      { ...status, planCheck: { verdict: "progress", followUps: [extra] } },
      { plans: ["- real — x"] },
      'follow-up slug "ghost"',
    ],
    [
      "plan-check",
      { ...status, planCheck: { verdict: "progress", followUps: [extra] } },
      { plans: ["- ghost — x"], lastCall: true },
      "last call",
    ],
    [
      "done",
      { ...status, ending: integrate },
      { missing: ["plan.md"] },
      "file plan.md is missing",
    ],
  ];
  test.each(cases)("%s refuses %j", (output, raw, turn, line) => {
    expect(OUTPUTS[output]!.check(raw, turn).join("\n")).toContain(line);
  });

  test("a good delivery has no findings in any leg", () => {
    const good: Record<string, unknown> = {
      implement: task,
      report: task,
      findings: { ...task, findings: ["f"] },
      review: { ...task, verdict: "approve" },
      adjudication: { ...task, verdict: "approve" },
      qa: { ...task, qa: { verdict: "accept", findings: [] } },
      done: status,
      pm: status,
      opinion: { ...status, planReview: { technical: [], planNotes: [] } },
      "plan-check": { ...status, planCheck: { verdict: "progress" } },
    };
    expect(Object.keys(good).sort()).toEqual(Object.keys(OUTPUTS).sort());
    for (const [name, output] of Object.entries(OUTPUTS))
      expect([name, output.check(good[name], { lastCall: true })]).toEqual([
        name,
        [],
      ]);
  });
});

test("plan leg: the architect is asked exactly when today's record reader says so", () => {
  const flow = flows.plan!;
  const check = flow.steps.find((step) => step.id === "plan-check")!;
  const followUp = {
    slug: "more",
    kind: "new",
    reason: "r",
    evidence: "e",
    title: "t",
    body: "b",
  };
  for (const verdict of ["progress", "architect"] as const)
    for (const followUps of [[], [followUp]]) {
      const planCheck = { verdict, evidence: [], followUps, concerns: [] };
      const checked = rec(1, {
        step: "plan-check",
        slug: undefined,
        outcome: outcome(1, {
          ending: undefined,
          status: "done",
          planCheck,
        } as never),
      });
      // The PM carries every follow-up out; "leave" has no place in the proposal.
      const routes = script(2, {
        step: "plan-check-routes",
        slug: undefined,
        ok: true,
        outcome: outcome(2, {
          ending: undefined,
          status: "done",
          planCheckRoutes: followUps.map(({ slug }) => ({
            slug,
            action: "continue",
            reason: "r",
          })),
        } as never),
      });
      const decision = check.output.decide(checked.outcome!);
      expect(decision.kind === "end").toBe(
        planCheckRouted([checked, routes], checked),
      );
      if (decision.kind !== "end")
        expect(decision.kind).toBe(followUps.length > 0 ? "changes" : "pass");
    }
});

test("a custom flow: a read-only step keeps its file, its worktree edits are dropped", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "step-contract-"));
  try {
    const [worktree, folder] = [
      path.join(root, "wt"),
      path.join(root, "launch"),
    ];
    mkdirSync(worktree);
    mkdirSync(path.join(folder, "design"), { recursive: true });
    const git = (...args: string[]) =>
      Bun.$`git ${args}`.cwd(worktree).quiet().text();
    await git("init", "-q");
    await git("config", "user.email", "poc@example.com");
    await git("config", "user.name", "poc");
    await git("commit", "--allow-empty", "-qm", "base");
    const [design, implement] = flows.ui!.steps;

    expect(missingFiles(design!, folder)).toEqual(["design/mockup.html"]);
    writeFileSync(path.join(folder, "design/mockup.html"), "<main/>");
    expect(missingFiles(design!, folder)).toEqual([]);

    writeFileSync(path.join(worktree, "scratch.ts"), "x");
    await settleWorktree(design!, worktree);
    expect(existsSync(path.join(worktree, "scratch.ts"))).toBe(false);

    writeFileSync(path.join(worktree, "app.ts"), "x");
    await settleWorktree(implement!, worktree);
    expect(await git("log", "--format=%s", "--name-only", "-1")).toBe(
      "implement\n\napp.ts\n",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
