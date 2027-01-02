import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import {
  advance,
  compileFlow,
  initialState,
} from "../../scripts/replay-flow.js";
import { runReplayOracleCli } from "../../scripts/replay-oracle.js";
import {
  parseRecordsOutput,
  parseReplayHistory,
  replayHistory,
  synthesizeTasksFromRecords,
} from "../../scripts/replay-oracle-core.js";
import { formatReplayTrace } from "../../scripts/replay-oracle-format.js";
import type { ReplayReducer } from "../../scripts/replay-oracle-types.js";
import { dispatch } from "../../src/cli/dispatch.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { derive } from "../../src/kernel/derive.js";
import type {
  FlowDefinition,
  State,
  StepRecord,
  TaskFile,
} from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { pipeline, raise } from "../kernel/dev-cicd-raise-helpers.js";
import { script, task } from "../kernel/helpers.js";

const REPLAY_FIXTURES = path.resolve(import.meta.dir, "../fixtures/replay");
const DEMO_RECORDS_ROOT = path.resolve(import.meta.dir, "../fixtures/records");

function loadFixture(name: string) {
  const file = path.join(REPLAY_FIXTURES, name);
  return parseReplayHistory(fs.readFileSync(file, "utf8"), name);
}

async function captureConsole(
  run: () => Promise<number>,
): Promise<{ code: number; out: string; err: string }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) =>
    errors.push(args.map(String).join(" "));
  try {
    const code = await run();
    return { code, out: logs.join("\n"), err: errors.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

describe("replay oracle — synthetic histories", () => {
  it("can branch from a saved turn without spending its launch budget twice", () => {
    const { tasks, records, flows } = loadFixture("spike-and-edited-flow.json");
    const task = tasks[0]!;
    const flow = compileFlow(flows![task.flow]!, task);
    const state = initialState(flow, null);
    const initial = structuredClone(state);
    const event = { kind: "turn" as const, record: records[0]! };
    const first = advance(flow, state, event);
    expect(first.turns).toBe(1);
    expect(state).toEqual(initial);
    expect(advance(flow, state, event)).toEqual(first);
    expect(
      advance(flow, first, {
        ...event,
        record: { ...event.record, endedAt: undefined },
      }),
    ).toEqual(first);
    expect(() => replayHistory(tasks, Array(2049).fill(event.record))).toThrow(
      "exceeds",
    );
  });

  it("clears an incident on the repository fallback gate across restart", () => {
    const tasks = [task("dev-1"), task("dev-2")];
    const records = [
      raise(1, "dev-1", { summary: "goal gates red", evidence: "CI red" }),
      pipeline(2, 1),
      script(3, {
        slug: "dev-2",
        step: "merge-checks",
        ok: true,
        checks: [
          {
            name: "specs",
            ok: true,
            summary: "green",
            output: "",
            fingerprint: "specs:green",
          },
        ],
      }),
    ];
    const gate = {
      id: "specs",
      command: "bun test",
      format: { junit: "junit.xml" },
    };
    const replay = replayHistory(tasks, records, {
      gateCatalog: { gates: [gate], fallbackGate: gate },
    });
    expect(replay.ok).toBe(true);
    expect(replay.snapshots[1]!.cicdConcern?.concernSeq).toBe(1);
    expect(replay.snapshots[2]!.cicdConcern).toBeNull();
    expect(
      replayHistory(tasks, records).snapshots[2]!.cicdConcern,
    ).not.toBeNull();
  });

  it("replays happy path with QA change request and unfinished orphan without restart diffs", () => {
    const history = loadFixture("happy-path-and-changes.json");
    const result = replayHistory(history.tasks, history.records);

    expect(result.ok).toBe(true);
    expect(result.restartDiffs).toEqual([]);
    expect(result.comparisonDiffs).toEqual([]);
    expect(result.snapshots).toHaveLength(history.records.length);

    // After implement (seq 3): moves to checks.
    const afterImpl = result.snapshots[2]!.tasks.alpha!;
    expect(afterImpl.position.phase).toBe("checks");
    expect(afterImpl.nextAction).toEqual({ kind: "checks", slug: "alpha" });
    expect(afterImpl.counts.turns).toBe(1);

    // Unfinished QA record (seq 5) contributes nothing; next action stays qa@r1.
    const afterOrphan = result.snapshots[4]!.tasks.alpha!;
    expect(afterOrphan.position.phase).toBe("qa");
    expect(afterOrphan.nextAction).toEqual({
      kind: "step",
      slug: "alpha",
      step: "qa",
      round: 1,
    });
    expect(afterOrphan.counts.turns).toBe(1);

    // QA change request (seq 6) increments round and changeRequests count.
    const afterChanges = result.snapshots[5]!.tasks.alpha!;
    expect(afterChanges.position.phase).toBe("implement");
    expect(afterChanges.position.round).toBe(2);
    expect(afterChanges.counts.launches.qa).toEqual({
      glitches: 0,
      changeRequests: 1,
      failures: 0,
    });

    // Final merge (seq 11) lands the task with commit recorded.
    const final = result.snapshots.at(-1)!.tasks.alpha!;
    expect(final.position.status).toBe("merged");
    expect(final.position.phase).toBe("done");
    expect(final.effects.commit).toBe("abc1234567890");
    expect(final.nextAction).toBeNull();
  });

  it("replays gate failures, pending signal, stopped-task-settler grant, and recovery", () => {
    const history = loadFixture("pending-signal-and-settler.json");
    const result = replayHistory(history.tasks, history.records);

    // PreTurnBranchSync sends the first charged red straight to repair.
    expect(
      result.comparisonDiffs.every((d) =>
        d.intentSlugs?.includes("PreTurnBranchSync"),
      ),
    ).toBe(true);
    expect(
      result.comparisonDiffs.find((d) => d.path === "tasks.beta.position.phase")
        ?.candidate,
    ).toBe("implement");
    expect(result.comparisonDiffs.every((d) => d.seq === 2)).toBe(true);
    expect(result.restartDiffs).toEqual([]);

    // First charged red checks (seq 2) raises a pending gates signal.
    const afterFirstRed = result.snapshots[1]!.tasks.beta!;
    expect(afterFirstRed.pending.pendingSignal?.kind).toBe("gates");
    expect(afterFirstRed.position.phase).toBe("stopped-task-settler");
    expect(afterFirstRed.nextAction).toEqual({
      kind: "step",
      slug: "beta",
      step: "stopped-task-settler",
      round: 1,
    });

    // Settler changes verdict (seq 3) clears signal, increments settlerCalls, opens gateFix.
    const afterSettler = result.snapshots[2]!.tasks.beta!;
    expect(afterSettler.pending.pendingSignal).toBeNull();
    expect(afterSettler.counts.settlerCalls).toBe(1);
    expect(afterSettler.position.gateFix).toBe(true);
    expect(afterSettler.position.phase).toBe("implement");

    // Final merge succeeds.
    expect(result.snapshots.at(-1)!.tasks.beta!.position.status).toBe("merged");
  });

  it("replays merge conflict resolve with outside edits, blocked ending, and already-done finish", () => {
    const history = loadFixture("conflict-resolve-and-ending.json");
    const result = replayHistory(history.tasks, history.records);

    expect(result.ok).toBe(false);
    // TaskFlowEndings sends a blocked proposal past QA to the reviewer.
    expect(
      result.comparisonDiffs.every((d) =>
        d.intentSlugs?.includes("TaskFlowEndings"),
      ),
    ).toBe(true);
    expect(
      result.comparisonDiffs
        .filter((d) => d.path === "tasks.delta.position.phase")
        .map((d) => d.candidate),
    ).toEqual(Array(history.records.length - 6).fill("review"));
    expect(
      result.comparisonDiffs.every(
        (d) => d.slug === "delta" || d.path === "actions",
      ),
    ).toBe(true);
    expect(result.restartDiffs).toEqual([]);

    // Merge conflict (seq 5) moves gamma to resolve.
    const afterConflict = result.snapshots[4]!.tasks.gamma!;
    expect(afterConflict.position.phase).toBe("resolve");
    expect(afterConflict.nextAction).toEqual({
      kind: "step",
      slug: "gamma",
      step: "resolve",
      round: 1,
    });

    // Resolve with outside file (seq 6) routes back to qa at round 2.
    const afterResolve = result.snapshots[5]!.tasks.gamma!;
    expect(afterResolve.position.phase).toBe("qa");
    expect(afterResolve.position.round).toBe(2);

    // Blocked ending (seq 7) parks delta with blocked cause.
    const afterBlocked = result.snapshots[6]!.tasks.delta!;
    expect(afterBlocked.pending.park?.kind).toBe("blocked");
    expect(afterBlocked.position.phase).toBe("parked");
    expect(afterBlocked.nextAction?.kind).toBe("park");

    // Already-done ending (seq 8) schedules finish without merge; seq 9 finishes.
    const afterAlreadyDone = result.snapshots[7]!.tasks.epsilon!;
    expect(afterAlreadyDone.position.phase).toBe("finish");
    expect(afterAlreadyDone.nextAction).toEqual({
      kind: "finish",
      slug: "epsilon",
    });
    const afterFinish = result.snapshots[8]!.tasks.epsilon!;
    expect(afterFinish.position.status).toBe("finished");
    expect(afterFinish.effects.cause?.kind).toBe("already-done");

    expect(result.snapshots.at(-1)!.tasks.gamma!.position.status).toBe(
      "merged",
    );
  });

  it("replays writable spike ending in finish, edited flow without qa, and partial PM turn records", () => {
    const history = loadFixture("spike-and-edited-flow.json");
    const result = replayHistory(history.tasks, history.records, {
      flows: history.flows,
    });

    expect(result.ok).toBe(true);
    expect(result.restartDiffs).toEqual([]);

    // Writable spike with a commit still routes to finish, not merge.
    const spikeAfterReview = result.snapshots[2]!.tasks["zeta-spike"]!;
    expect(spikeAfterReview.position.phase).toBe("finish");
    expect(spikeAfterReview.nextAction).toEqual({
      kind: "finish",
      slug: "zeta-spike",
    });
    expect(result.snapshots[3]!.tasks["zeta-spike"]!.position.status).toBe(
      "finished",
    );

    // Partially accepted PM records do not advance turns or phase.
    const afterPartialPm = result.snapshots[5]!.tasks["eta-edited"]!;
    expect(afterPartialPm.counts.turns).toBe(0);
    expect(afterPartialPm.position.phase).toBe("implement");

    // Edited flow skips qa and routes checks directly to review.
    const afterChecks = result.snapshots[7]!.tasks["eta-edited"]!;
    expect(afterChecks.position.phase).toBe("review");
    expect(afterChecks.nextAction).toEqual({
      kind: "step",
      slug: "eta-edited",
      step: "review",
      round: 1,
    });
    expect(result.snapshots.at(-1)!.tasks["eta-edited"]!.position.status).toBe(
      "merged",
    );
  });
});

describe("replay oracle — deliberately changed rules", () => {
  it("reports every difference across position, pending, counts, effects, next-action, and goal without stopping early", () => {
    const history = loadFixture("pending-signal-and-settler.json");
    const mutated: ReplayReducer = (
      tasks: TaskFile[],
      records: StepRecord[],
      flows: Record<string, FlowDefinition>,
    ): State => {
      const state = derive(tasks, records, flows);
      const beta = state.tasks.beta;
      if (beta && beta.pendingSignal) {
        return {
          ...state,
          goal: "blocked",
          tasks: {
            ...state.tasks,
            beta: {
              ...beta,
              phase: "review",
              round: beta.round + 1,
              pendingSignal: undefined,
              turns: beta.turns + 1,
              commit: "mutated-commit",
            },
          },
        };
      }
      return state;
    };

    const result = replayHistory(history.tasks, history.records, {
      candidate: mutated,
    });

    expect(result.ok).toBe(false);
    expect(result.restartDiffs).toEqual([]);
    const categories = new Set(
      result.comparisonDiffs.map((diff) => diff.category),
    );
    expect(categories).toEqual(
      new Set([
        "goal",
        "position",
        "pending",
        "counts",
        "effects",
        "next-action",
      ]),
    );
    const trace = formatReplayTrace(result);
    expect(trace).toContain("DIFF #");
    expect(trace).toContain("ok=false");
  });

  it("detects non-idempotent candidate reducer across a simulated restart", () => {
    const history = loadFixture("happy-path-and-changes.json");
    let call = 0;
    const leaky: ReplayReducer = (tasks, records, flows) => {
      call += 1;
      const state = derive(tasks, records, flows);
      const alpha = state.tasks.alpha;
      if (alpha && call % 2 === 0 && records.some((r) => !r.endedAt)) {
        return {
          ...state,
          tasks: {
            ...state.tasks,
            alpha: { ...alpha, turns: alpha.turns + 1 },
          },
        };
      }
      return state;
    };

    const result = replayHistory(history.tasks, history.records, {
      candidate: leaky,
    });

    expect(result.ok).toBe(false);
    expect(result.restartDiffs.length).toBeGreaterThan(0);
    expect(result.restartDiffs.every((d) => d.category === "restart")).toBe(
      true,
    );
  });
});

describe("replay oracle — factory records integration & failure paths", () => {
  it("parses JSON and YAML output from factory records and replays it", async () => {
    const repoDir = makeTmp("factory-replay-oracle-");
    try {
      fs.mkdirSync(path.join(repoDir, ".factory"), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, ".factory", "repo.yaml"),
        yaml.stringify({ artifactRoot: DEMO_RECORDS_ROOT }),
        "utf8",
      );

      const goalArgs = ["--repo", repoDir, "--goal"];
      const goal = await captureConsole(() =>
        runReplayOracleCli([...goalArgs, "demo", "--json"]),
      );
      expect(goal.code).toBe(0);
      expect(JSON.parse(goal.out).snapshots).toHaveLength(9);
      fs.mkdirSync(path.join(repoDir, "empty"));
      fs.writeFileSync(
        path.join(repoDir, ".factory", "repo.yaml"),
        yaml.stringify({ artifactRoot: repoDir }),
      );
      await expect(runReplayOracleCli([...goalArgs, "empty"])).rejects.toThrow(
        "no records",
      );
      fs.writeFileSync(
        path.join(repoDir, ".factory", "repo.yaml"),
        yaml.stringify({ artifactRoot: DEMO_RECORDS_ROOT }),
      );
      const file = path.join(repoDir, "records");
      fs.writeFileSync(file, "[]");
      await expect(runReplayOracleCli(["--records", file])).rejects.toThrow(
        "no records",
      );
      for (const flag of ["--json", ""]) {
        const args = ["records", "--repo", repoDir, "--goal", "demo"];
        if (flag) args.push(flag);
        const printed = await captureConsole(() => dispatch(args));
        expect(printed.code).toBe(0);

        fs.writeFileSync(file, printed.out);
        const replay = await captureConsole(() =>
          runReplayOracleCli(["--records", file, "--json"]),
        );
        expect(replay.code).toBe(0);
        expect(JSON.parse(replay.out).snapshots).toHaveLength(9);
        const stdin = Bun.spawnSync(
          [
            process.execPath,
            "scripts/replay-oracle.ts",
            "--records",
            "-",
            "--json",
          ],
          { stdin: Buffer.from(printed.out) },
        );
        expect(stdin.exitCode).toBe(0);
        expect(JSON.parse(stdin.stdout.toString())).toEqual(
          JSON.parse(replay.out),
        );
        const records = parseRecordsOutput(printed.out);
        expect(records.length).toBe(9);
        const tasks = synthesizeTasksFromRecords(records);
        const result = replayHistory(tasks, records);
        expect(result.ok).toBe(true);
        expect(result.restartDiffs).toEqual([]);
      }
    } finally {
      removeTreeSync(repoDir);
    }
  });

  it("runs CLI on a fixture with --json and rejects malformed inputs loudly", async () => {
    const fixture = path.join(REPLAY_FIXTURES, "happy-path-and-changes.json");
    const run = await captureConsole(() =>
      runReplayOracleCli(["--fixture", fixture, "--json"]),
    );
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.out) as { ok: boolean; snapshots: unknown[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.snapshots).toHaveLength(11);

    expect(() => parseRecordsOutput("")).toThrow("records input is empty");
    expect(() => parseRecordsOutput("{bad")).toThrow(
      "failed to parse records JSON",
    );
    expect(() => parseRecordsOutput(JSON.stringify({ seq: 1 }))).toThrow(
      "records must be an array of records",
    );
    expect(() => parseRecordsOutput(JSON.stringify([{ step: "x" }]))).toThrow(
      "records[0] is missing numeric seq",
    );
    expect(() => parseRecordsOutput(JSON.stringify([{ seq: 1 }]))).toThrow(
      "records[0] is missing string step",
    );

    await expect(runReplayOracleCli([])).rejects.toThrow(
      "provide one of --records, --fixture, or --repo/--goal",
    );
    await expect(
      runReplayOracleCli(["--fixture", fixture, "--records", fixture]),
    ).rejects.toThrow("mutually exclusive");
    await expect(runReplayOracleCli(["--goal", "demo"])).rejects.toThrow(
      "goal replay requires both --repo <path> and --goal <name>",
    );
  });
});
