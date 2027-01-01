import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import {
  contextDataRelPath,
  contextPackRelPath,
  PACK_SECTIONS,
} from "../../src/kernel/context-pack.js";
import { PACK_PREP_STEP } from "../../src/kernel/pack-prep.js";
import { scriptMeta } from "../../src/kernel/record.js";
import {
  cleanup,
  launch,
  makeGoal,
  scriptDigest,
  simpleTask,
  storeOf,
  writePlan,
  writeTask,
} from "./e2e-helpers.js";
import { cause, causeText, task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptPackPreparer,
  setupFlowRepo,
  whenTurn,
  writeTask as writeRuntimeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const PLAN = `# Milestone 1

## later
Nothing to dispatch yet; the plan is the architect's.
`;

async function listsStartedWithoutEndRecordsAsPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  fs.writeFileSync(path.join(runtime.store.goalDir, "plan.md"), PLAN, "utf8");
  const closed = await runtime.store.startRecord({
    iteration: 1,
    slug: "alpha",
    step: "implement",
    round: 1,
    actor: "agent",
  });
  await closed.finish({ ok: true });
  const open = await runtime.store.startRecord({
    iteration: 1,
    slug: "beta",
    step: "implement",
    round: 1,
    actor: "agent",
  });
  harness.script((req, ctx) => {
    fs.appendFileSync(
      path.join(runtime.store.goalDir, "plan.md"),
      "\n## architect edit\n",
      "utf8",
    );
    ctx.writeOutcome(
      outcome({ summary: "planned nothing yet", decision: "continue" }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
    return fakeTurnResult(req);
  });
  scriptPackPreparer(harness, ["paths", "openRecords"]);

  const runPath = runtime.configs.files?.run;
  expect(runPath).toBe(path.join(repo.dir, ".factory/run.yaml"));

  return { runtime, closed, open, runPath };
}

async function listsStartedWithoutEndRecordsAsPart2(
  scope: Awaited<ReturnType<typeof listsStartedWithoutEndRecordsAsPart1>>,
) {
  const { runtime, runPath, open, closed } = scope;
  const boundary = await runBoundary(runtime, {
    relaunch: false,
    runConfigPath: runPath,
  });
  expect(boundary.decision).toBe("continue");
  const packRel = contextPackRelPath(boundary.iteration);
  const data = JSON.parse(
    fs.readFileSync(
      path.join(runtime.store.goalDir, contextDataRelPath(boundary.iteration)),
      "utf8",
    ),
  );
  expect(JSON.stringify(data.openRecords)).toContain(open.dir);
  expect(JSON.stringify(data.openRecords)).not.toContain(closed.dir);
  expect(data.paths.runConfig).toBe(runPath);
  const pack = fs.readFileSync(
    path.join(runtime.store.goalDir, packRel),
    "utf8",
  );
  expect(pack).toContain("(#openRecords)");
  expect(pack).toContain("(#paths)");
}

async function neverTruncatesStatusTableHundred(
  goal: ReturnType<typeof makeGoal>,
) {
  const store = storeOf(goal);
  const slugs: string[] = [];
  for (let i = 0; i < 100; i++) {
    const slug = `bulk-${String(i).padStart(3, "0")}`;
    slugs.push(slug);
    writeTask(goal.goalDir, simpleTask(slug, `${slug}.txt`));
    await store.appendRecord(scriptMeta(1, "park", { slug }), {
      ok: true,
      cause: cause("seeded terminal for pack size"),
    });
  }
  const harness = new FakeHarness({ id: "fake" });
  scriptDigest(harness, goal.goalDir, 2);
  harness.script((req, ctx) => {
    writePlan(goal.goalDir, PLAN);
    ctx.writeOutcome(
      outcome({ summary: "planned nothing yet", decision: "continue" }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
    return fakeTurnResult(req);
  });
  scriptPackPreparer(harness, PACK_SECTIONS);

  await launch(goal.repo, harness);

  const records = await storeOf(goal).listRecords();
  const architect = records.find((r) => r.step === "architect");
  expect(architect).toBeDefined();
  const pack = fs.readFileSync(
    path.join(goal.goalDir, contextPackRelPath(architect!.iteration)),
    "utf8",
  );
  expect(Buffer.byteLength(pack, "utf8")).toBeLessThan(32 * 1024);
  expect(pack).toContain("100 open tasks (100 parked)");
  expect(pack).toContain("(#tasks)");
  for (const slug of slugs) expect(pack).not.toContain(`| ${slug} |`);
  const data = JSON.parse(
    fs.readFileSync(
      path.join(goal.goalDir, contextDataRelPath(architect!.iteration)),
      "utf8",
    ),
  );
  expect(data.tasks).toHaveLength(slugs.length);
  expect(data.tasks.map((entry: { slug: string }) => entry.slug)).toEqual(
    slugs,
  );

  expect(data.paths.intent).toBe(path.join(goal.goalDir, "intent.md"));
  expect(data.paths.plan).toBe(path.join(goal.goalDir, "plan.md"));
  expect(data.paths.previousDigest).toBe(
    path.join(goal.goalDir, "iterations/2/digest.md"),
  );
  expect(data.paths.runConfig).toBe(
    path.join(goal.repo.dir, ".factory/run.yaml"),
  );
  expect(pack).toContain("## Debt register");
  expect(pack).toContain("- none open");
  expect(pack).toContain("## Open records (started, no end)\n- none");
  expect(pack).toContain("(#paths)");
  expect(architect?.iterationPackBytes).toBe(Buffer.byteLength(pack, "utf8"));
}

async function fallsBackScriptRenderRecordsGlitchPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await writeRuntimeTask(runtime, task("alpha"));
  fs.writeFileSync(path.join(runtime.store.goalDir, "plan.md"), PLAN, "utf8");
  const wasteRecord = "records/00001-i1-waste-turn-implement-r1";
  fs.mkdirSync(path.join(runtime.store.goalDir, "iterations/1"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(runtime.store.goalDir, "iterations/1/summary.md"),
    `# Iteration 1 summary\n\n## Waste\n- wasted turns: 1 of 3 agent turns\n- records:\n  - ${wasteRecord}: implementer/implementer (implement r1) — structure: infra — infra: network\n\n## Metrics\n- turns: 1\n`,
    "utf8",
  );
  harness.script(
    (req, ctx) => {
      fs.appendFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "\n## architect edit\n",
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({ status: "failed", summary: "could not read the data" }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: PACK_PREP_STEP }) },
  );

  const boundary = await runBoundary(runtime, {
    relaunch: false,
    iteration: 2,
  });

  return { runtime, wasteRecord, boundary };
}

async function fallsBackScriptRenderRecordsGlitchPart2(
  scope: Awaited<ReturnType<typeof fallsBackScriptRenderRecordsGlitchPart1>>,
) {
  const { boundary, runtime, wasteRecord } = scope;
  expect(boundary.decision).toBe("continue");
  const pack = fs.readFileSync(
    path.join(runtime.store.goalDir, contextPackRelPath(2)),
    "utf8",
  );
  expect(pack).toContain("# Context pack — goal demo, iteration 2");
  expect(pack).toContain("## Task status");
  expect(pack).toContain("(#tasks)");
  expect(pack).not.toContain("| alpha |");
  expect(pack).toContain("## Waste (previous iteration summary)");
  expect(pack).toContain("wasted turns: 1 of 3 agent turns");
  expect(pack).toContain("(#previousWaste)");
  expect(pack).not.toContain(
    `${wasteRecord}: implementer/implementer (implement r1) — structure: infra — infra: network`,
  );
  const fallback = (await runtime.store.listRecords()).find(
    (record) => record.step === "packprep-fallback",
  );
  expect(fallback?.ok).toBe(false);
  expect(fallback?.launchKind).toBe("glitch");
  expect(causeText(fallback?.cause)).toContain(
    "turn declared failed: could not read the data",
  );
  expect(causeText(fallback?.cause)).toContain(
    "the script render is this iteration's pack",
  );
}

async function hasPreparerReturnFullSectionsPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await writeRuntimeTask(runtime, task("alpha"));
  fs.writeFileSync(path.join(runtime.store.goalDir, "plan.md"), PLAN, "utf8");
  const packRel = contextPackRelPath(2);
  const dataRel = contextDataRelPath(2);
  const divergentPack = "# Prepared pack\n\n## Paths\n- plan: /goal/plan.md\n";
  const wasteRecord = "records/00001-i1-waste-turn-implement-r1";
  fs.mkdirSync(path.join(runtime.store.goalDir, "iterations/1"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(runtime.store.goalDir, "iterations/1/summary.md"),
    `# Iteration 1 summary\n\n## Waste\n- records:\n  - ${wasteRecord}: implementer/implementer (implement r1) — structure: infra — infra: network\n\n## Metrics\n- turns: 1\n`,
    "utf8",
  );
  const state = { prepPrompt: "" };
  harness.script(
    (req, ctx) => {
      state.prepPrompt = promptWithFolder(req);
      const data = JSON.parse(
        fs.readFileSync(path.join(runtime.store.goalDir, dataRel), "utf8"),
      );
      expect(data.tasks).toContainEqual(
        expect.objectContaining({ slug: "alpha", status: "ready" }),
      );
      expect(data.paths.previousWaste).toContain(wasteRecord);
      // A pack the preparer writes is never the index: the script overwrites it.
      fs.writeFileSync(
        path.join(runtime.store.goalDir, packRel),
        divergentPack,
        "utf8",
      );
      ctx.writeOutcome(
        outcome({
          summary: "selected the index sections",
          packSections: ["codeMap", "pending"],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: PACK_PREP_STEP }) },
  );

  return { harness, runtime, packRel, dataRel, divergentPack, state };
}

function expectPreparedPack(
  pack: string,
  scope: {
    dataPath: string;
    divergentPack: string;
  },
): void {
  expect(pack).toContain("# Context pack — goal demo, iteration 2");
  // A listed section stays a one-line summary and a pointer.
  expect(pack).toContain("## Code map");
  expect(pack).toContain(`- full: ${scope.dataPath} (#codeMap)`);
  expect(pack).toContain("## Pending");
  expect(pack).toContain("1 ready, 0 waiting on deps (1 pending)");
  expect(pack).toContain(`- full: ${scope.dataPath} (#pending)`);
  expect(pack).toContain(`- full: ${scope.dataPath} (#paths)`);
  expect(pack).not.toContain("(#tasks)");
  expect(pack).not.toContain("(#taskFiles)");
  expect(pack).not.toContain(scope.divergentPack);
}

async function hasPreparerReturnFullSectionsPart2(
  scope: Awaited<ReturnType<typeof hasPreparerReturnFullSectionsPart1>>,
) {
  const { harness, runtime, packRel, divergentPack, state, dataRel } = scope;
  const dataPath = path.join(runtime.store.goalDir, dataRel);
  const expected = { dataPath, divergentPack };
  harness.script(
    (req, ctx) => {
      expectPreparedPack(
        fs.readFileSync(path.join(runtime.store.goalDir, packRel), "utf8"),
        expected,
      );
      fs.appendFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "\n## architect edit\n",
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );

  const boundary = await runBoundary(runtime, {
    relaunch: false,
    iteration: 2,
  });
  expect(boundary.decision).toBe("continue");
  expect(boundary.packPath).toBe(packRel);
  const pack = fs.readFileSync(
    path.join(runtime.store.goalDir, packRel),
    "utf8",
  );
  expectPreparedPack(pack, expected);
  expect(state.prepPrompt).toContain(dataPath);
  expect(state.prepPrompt).toContain("packSections:");
  const records = await runtime.store.listRecords();
  const prep = records.find(
    (record) => record.step === PACK_PREP_STEP && record.actor === "agent",
  );
  expect(prep?.alias).toBe("pack-preparer");

  return { ...scope, records, prep };
}

async function hasPreparerReturnFullSectionsPart3(
  scope: Awaited<ReturnType<typeof hasPreparerReturnFullSectionsPart2>>,
) {
  const { prep, records } = scope;
  expect(prep?.outcome?.status).toBe("done");
  expect(records.some((record) => record.step === "packprep-fallback")).toBe(
    false,
  );
}

function registerBoundaryContextPackPart1(): void {
  it.skipIf(process.platform === "win32")(
    "writes the pack where the architect record measures it",
    async () => {
      const goal = makeGoal();
      try {
        const harness = new FakeHarness({ id: "fake" });
        harness.script((req, ctx) => {
          writePlan(goal.goalDir, PLAN);
          ctx.writeOutcome(
            outcome({ summary: "planned nothing yet", decision: "continue" }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
          return fakeTurnResult(req);
        });

        await launch(goal.repo, harness);

        const records = await storeOf(goal).listRecords();
        const architect = records.find((r) => r.step === "architect");
        expect(architect).toBeDefined();
        const packPath = path.join(goal.goalDir, contextPackRelPath(1));
        const written = fs.readFileSync(packPath);
        expect(written.length).toBeGreaterThan(0);
        expect(architect?.iterationPackBytes).toBe(written.length);
        const pack = fs.readFileSync(packPath, "utf8");
        expect(pack).toContain("(#paths)");
        expect(pack).not.toContain("- run config:");
        const data = fs.readFileSync(
          path.join(goal.goalDir, contextDataRelPath(1)),
          "utf8",
        );
        expect(data).toContain(path.join(goal.repo.dir, ".factory/run.yaml"));
        expect(pack).toContain("## Open records (started, no end)\n- none");
        // The first iteration's pack is the script render, never a preparer turn.
        expect(
          harness.calls.some(
            (call) => fakeTurnIdentity(call).step === PACK_PREP_STEP,
          ),
        ).toBe(false);
      } finally {
        cleanup(goal);
      }
    },
  );
}

function registerBoundaryContextPackPart2(): void {
  it("renders the index the preparer prepared from the full status data", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const scope1 = await hasPreparerReturnFullSectionsPart1(repo, goal);
      const scope2 = await hasPreparerReturnFullSectionsPart2(scope1);
      await hasPreparerReturnFullSectionsPart3(scope2);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("falls back to the script render and records a glitch when the preparer fails", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const scope1 = await fallsBackScriptRenderRecordsGlitchPart1(repo, goal);
      await fallsBackScriptRenderRecordsGlitchPart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("never truncates the status table with a hundred parked tasks", async () => {
    const goal = makeGoal();
    try {
      await neverTruncatesStatusTableHundred(goal);
    } finally {
      cleanup(goal);
    }
  });

  it("lists started-without-end records as open and names the run config", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const scope1 = await listsStartedWithoutEndRecordsAsPart1(repo, goal);
      await listsStartedWithoutEndRecordsAsPart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

describe("boundary context pack", () => {
  registerBoundaryContextPackPart1();

  registerBoundaryContextPackPart2();
});
