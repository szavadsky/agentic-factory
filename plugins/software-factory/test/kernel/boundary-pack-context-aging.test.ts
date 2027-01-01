import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptPackPreparer,
  setupFlowRepo,
  writeTask as writeRuntimeTask,
} from "./s2-helpers.js";
import { writeHold } from "./steer-helpers.js";
import { outcome } from "./test-env.js";

/** Parses the structured companion written alongside a context pack. */
function readContextData(
  runtime: KernelRuntime,
  iteration: number,
): Record<string, unknown> {
  const candidates = [
    contextPackRelPath(iteration).replace(
      "context-pack.md",
      "context-data.json",
    ),
    `iterations/${iteration}/context-data.json`,
    `iterations/${iteration}/context-pack-data.json`,
  ];
  const rel = candidates.find((candidate) =>
    fs.existsSync(path.join(runtime.store.goalDir, candidate)),
  );
  if (!rel) throw new Error(`no context-data.json for iteration ${iteration}`);
  return JSON.parse(
    fs.readFileSync(path.join(runtime.store.goalDir, rel), "utf8"),
  ) as Record<string, unknown>;
}

async function namesReadySpikeHeldByOwnSteerAtPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await writeRuntimeTask(runtime, task("landed", { scope: ["alpha-area"] }));
  await writeRuntimeTask(
    runtime,
    task("no-outcome-forensics-spike", {
      kind: "spike",
      flow: "spike",
      scope: ["outcome detector"],
    }),
  );
  // Segment 1 landed a sibling task; the spike started no turn in it.
  await runtime.store.appendRecord(scriptMeta(1, "merge", { slug: "landed" }), {
    ok: true,
  });
  await postSteer(
    runtime.store,
    "no-outcome-forensics",
    "Hold the spike until I answer.",
  );
  writeHold(runtime, "no-outcome-forensics", ["no-outcome-forensics-spike"]);

  const planPath = path.join(runtime.store.goalDir, "plan.md");
  fs.writeFileSync(planPath, "# Plan\n\n## landed\n", "utf8");
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "spike steer routed to the architect",
        steerRoutes: [{ steer: "no-outcome-forensics", route: "architect" }],
      }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    fs.appendFileSync(planPath, "\n## next\n", "utf8");
    ctx.writeOutcome(
      outcome({ summary: "saw the held spike", decision: "continue" }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "no new tasks" }));
    return fakeTurnResult(req);
  });

  scriptPackPreparer(harness, ["agedReady"]);
  const boundary = await runBoundary(runtime, { relaunch: false });
  expect(boundary.iteration).toBe(2);

  return { runtime };
}

async function namesReadySpikeHeldByOwnSteerAtPart2(
  scope: Awaited<ReturnType<typeof namesReadySpikeHeldByOwnSteerAtPart1>>,
) {
  const { runtime } = scope;
  const pack = fs.readFileSync(
    path.join(runtime.store.goalDir, contextPackRelPath(2)),
    "utf8",
  );
  expect(pack).toContain("## Ready, no turn in the last segment");
  expect(pack).toContain(
    "1 ready task with no turn in the last segment: no-outcome-forensics-spike",
  );
  expect(pack).toContain("(#agedReady)");
  const data = readContextData(runtime, 2);
  const agedReady = data.agedReady as Array<{ causes?: string[] }>;
  expect(agedReady).toHaveLength(1);
  expect(agedReady[0]?.causes).toContain("held by steer no-outcome-forensics");
  expect(pack).not.toContain("- landed: held");
}

/** The default implementer pool, preset as latched in the aging fixture. */
const IMPL_POOL = "fake+fake-implementer";

describe("boundary ready aging", () => {
  it("names a ready spike held by its own steer at the next boundary", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const scope1 = await namesReadySpikeHeldByOwnSteerAtPart1(repo, goal);
      await namesReadySpikeHeldByOwnSteerAtPart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("names a ready task whose next alias has no live tier", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeRuntimeTask(runtime, task("landed"));
      await writeRuntimeTask(runtime, task("starved"));
      await runtime.store.appendRecord(
        scriptMeta(1, "merge", { slug: "landed" }),
        { ok: true },
      );
      // The implementer's only tier sits in a quota cooldown.
      runtime.exhaustedPools.set(IMPL_POOL, { resetAt: Date.now() + 60_000 });
      await postSteer(runtime.store, "note", "Take a look at the plan.");

      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n\n## landed\n", "utf8");
      harness.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "note routed to the architect",
            steerRoutes: [{ steer: "note", route: "architect" }],
          }),
        );
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        fs.appendFileSync(planPath, "\n## next\n", "utf8");
        ctx.writeOutcome(
          outcome({ summary: "named the dead tier", decision: "continue" }),
        );
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "no new tasks" }));
        return fakeTurnResult(req);
      });

      scriptPackPreparer(harness, ["agedReady"]);
      const boundary = await runBoundary(runtime, { relaunch: false });
      expect(boundary.iteration).toBe(2);
      const pack = fs.readFileSync(
        path.join(runtime.store.goalDir, contextPackRelPath(2)),
        "utf8",
      );
      expect(pack).toContain(
        "1 ready task with no turn in the last segment: starved",
      );
      expect(pack).toContain("(#agedReady)");
      const data = readContextData(runtime, 2);
      const agedReady = data.agedReady as Array<{ causes?: string[] }>;
      expect(
        agedReady.some((entry) =>
          entry.causes?.some((cause) =>
            cause.includes('alias "implementer" has no live tier'),
          ),
        ),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

const EPIC_SUMMARY = `# Iteration 1 summary — epic \`alpha\`

status: epic-met
decision: done
architect: alpha

## Epic
- summary: alpha built the parser

## Tasks
- merged (1): alpha.build

## Concerns
- none

## Upward brief
- none
`;

describe("boundary epic summary links", () => {
  it("links each epic's latest summary with its rollup in the top pack", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeRuntimeTask(runtime, task("alpha.build", { epic: "alpha" }));
      await writeRuntimeTask(runtime, task("beta.build", { epic: "beta" }));
      await runtime.store.appendRecord(
        scriptMeta(1, "subarchitect", { architect: "alpha" }),
        {
          ok: true,
          outcome: {
            status: "done",
            summary: "planned alpha",
            concerns: [],
            forward: [],
            decision: "continue",
          },
        },
      );
      await runtime.store.writeFile(
        "iterations/1/epics/alpha/summary.md",
        EPIC_SUMMARY,
      );

      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n\n## alpha.build\n", "utf8");
      harness.script((req, ctx) => {
        fs.appendFileSync(planPath, "\n## next\n", "utf8");
        ctx.writeOutcome(
          outcome({ summary: "saw both epics", decision: "continue" }),
        );
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "no new tasks" }));
        return fakeTurnResult(req);
      });

      const boundary = await runBoundary(runtime, { relaunch: false });
      expect(boundary.iteration).toBe(2);
      const pack = fs.readFileSync(
        path.join(runtime.store.goalDir, contextPackRelPath(2)),
        "utf8",
      );
      const alphaSummary = path.join(
        runtime.store.goalDir,
        "iterations/1/epics/alpha/summary.md",
      );
      expect(pack).toContain("2 open tasks (2 ready); 2 epics (0 done)");
      expect(pack).not.toContain("## Epic");
      expect(pack).toContain("(#tasks)");
      expect(pack).not.toContain("iterations/1/epics/beta/summary.md");
      const data = readContextData(runtime, 2);
      const epicSummaries = data.epicSummaries as Array<{
        epic?: string;
        path?: string;
      }>;
      expect(
        epicSummaries.some(
          (entry) => entry.epic === "alpha" && entry.path === alphaSummary,
        ),
      ).toBe(true);
      expect(epicSummaries.some((entry) => entry.epic === "beta")).toBe(false);
      expect(
        JSON.stringify(data).includes("iterations/1/epics/beta/summary.md"),
      ).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
