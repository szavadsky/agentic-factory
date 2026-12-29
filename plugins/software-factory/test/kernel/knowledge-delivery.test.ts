import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { shellQuote } from "../../src/core/shell-quote.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import { promptVars } from "../../src/kernel/flow-context.js";
import {
  SPIKE_REPORT_CHECK,
  spikeReportPath,
} from "../../src/kernel/spike-report.js";
import type { KernelRuntime, TaskFile } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";
import { deriveState, task } from "./helpers.js";
import { cleanupProbe, makeProbe, runs } from "./multirepo-landing-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const factFinder = (slug: string): TaskFile =>
  task(slug, {
    type: "fact-finder",
    kind: "spike",
    flow: "fact-find",
    nogit: true,
  });

const committedSpike = (slug: string): TaskFile =>
  task(slug, {
    type: "spike",
    kind: "spike",
    flow: "spike",
    nogit: false,
  });

const analysis = (slug: string): TaskFile =>
  task(slug, {
    type: "analysis",
    kind: "development",
    flow: "analysis",
    nogit: true,
  });

async function runImplement(
  runtime: KernelRuntime,
  file: TaskFile,
): Promise<void> {
  const state = (await deriveState(runtime)).tasks[file.slug];
  if (!state) throw new Error(`no derived state for ${file.slug}`);
  await executeTaskAction(
    runtime,
    file,
    { kind: "step", slug: file.slug, step: "implement", round: state.round },
    1,
    state,
  );
}

async function runChecks(
  runtime: KernelRuntime,
  file: TaskFile,
): Promise<void> {
  const state = (await deriveState(runtime)).tasks[file.slug];
  if (!state) throw new Error(`no derived state for ${file.slug}`);
  await executeTaskAction(
    runtime,
    file,
    { kind: "checks", slug: file.slug },
    1,
    state,
  );
}

async function checksRecords(runtime: KernelRuntime, slug: string) {
  const records = await runtime.store.listRecords();
  return records.filter(
    (record) => record.slug === slug && record.step === "checks",
  );
}

const EXTRA_VARS = {
  last_call: "false",
  max_rounds: "3",
  branch: "factory-task",
  integration_head: "0000000",
  conflicts: "none",
  gate_log_path: "none",
};

async function renderImplementer(
  runtime: KernelRuntime,
  file: TaskFile,
): Promise<{ shape: string; prompt: string; example: string }> {
  const flow = {
    steps: [
      {
        id: "implement",
        prompt: "implementer",
        alias: "implementer",
        schema: "implement",
      },
    ],
  };
  const vars = promptVars(
    runtime,
    { ...file, type: undefined },
    path.join(runtime.paths.worktreeRoot, file.slug),
    [],
    1,
    flow,
    undefined,
    "implement",
  );
  const prompt = runtime.prompts.render("implementer", {
    ...vars,
    ...EXTRA_VARS,
    outcome_path: path.join(
      runtime.paths.worktreeRoot,
      file.slug,
      "outcome.yaml",
    ),
  });
  return {
    shape: vars.delivery_shape!,
    prompt,
    example: vars.outcome_schema!,
  };
}

describe("knowledge delivery shapes in the assignment", () => {
  it("tells a report-only nogit spike, a committed spike and development apart", async () => {
    const runtime = runtimeFor(
      new FakeHarness({ id: "fake" }),
      makeTmp("factory-delivery-shape-"),
    );

    const fact = await renderImplementer(runtime, factFinder("fact"));
    expect(fact.shape).toBe("nogit-report");
    expect(fact.prompt).toContain(
      "Report-only `nogit` spike delivers the finding outside git",
    );
    expect(fact.prompt).toContain(
      "a report-only `nogit` spike delivers outside git with no commit",
    );
    expect(fact.prompt).not.toContain("commit the report at");
    expect(fact.example).not.toContain("cicdConcern");

    const spike = await renderImplementer(
      runtime,
      committedSpike("probe-spike"),
    );
    expect(spike.shape).toBe("committed-report");
    expect(spike.prompt).toContain(
      `commit the report at \`${spikeReportPath("probe-spike")}\``,
    );
    expect(spike.prompt).not.toContain("Report-only `nogit` spike");
    expect(spike.example).not.toContain("cicdConcern");

    const dev = await renderImplementer(runtime, task("dev-task"));
    expect(dev.shape).toBe("development");
    expect(dev.prompt).toContain("Uncommitted edits that meet the done-when");
    expect(dev.example).toContain("cicdConcern");

    const analysisTask = await renderImplementer(
      runtime,
      analysis("analysis-task"),
    );
    expect(analysisTask.shape).toBe("nogit-development");
    expect(analysisTask.prompt).toContain(
      "`nogit` development: commit nothing",
    );
    expect(analysisTask.example).toContain("cicdConcern");
  });
});

describe("a fact finder delivering outside git", () => {
  it("runs no repo gates and takes no fix loop when it committed nothing", async () => {
    const probe = makeProbe("factory-knowledge-delivery-");
    const { repo, goal } = setupFlowRepo({
      gates: [
        {
          id: "red",
          command: `echo run >> ${shellQuote(probe.count)}; printf 'x.test.ts:\\n(fail) suite > broken\\n'; exit 1`,
        },
      ],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = factFinder("fact");
      await writeTask(runtime, file);
      harness.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "the library retries forever",
          }),
        );
        return fakeTurnResult(req);
      });
      await runImplement(runtime, file);
      await runChecks(runtime, file);

      expect(runs(probe)).toBe(0);
      const [checks] = await checksRecords(runtime, "fact");
      expect(checks!.ok).toBe(true);
      expect(checks!.checks).toEqual([]);
      const state = (await deriveState(runtime)).tasks.fact!;
      expect(state.phase).toBe("finish");
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(probe);
    }
  });

  it("gates real edits a nogit spike committed", async () => {
    const probe = makeProbe("factory-knowledge-edits-");
    const { repo, goal } = setupFlowRepo({
      gates: [
        {
          id: "red",
          command: `echo run >> ${shellQuote(probe.count)}; printf 'x.test.ts:\\n(fail) suite > broken\\n'; exit 1`,
        },
      ],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = factFinder("fact");
      await writeTask(runtime, file);
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "finding.md"), "# Finding\n");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "committed a finding file",
          }),
        );
        return fakeTurnResult(req);
      });
      await runImplement(runtime, file);
      await runChecks(runtime, file);

      expect(runs(probe)).toBeGreaterThan(0);
      const [checks] = await checksRecords(runtime, "fact");
      expect(checks!.ok).toBe(false);
      expect(checks!.checks?.map((check) => check.name)).toContain("red");
      const state = (await deriveState(runtime)).tasks.fact!;
      // A first charged red goes to the settler, not a blind fix round.
      expect(state.phase).toBe("stopped-task-settler");
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(probe);
    }
  });

  it("keeps the committed spike report check on a reused gate verdict", async () => {
    const probe = makeProbe("factory-spike-reuse-");
    const { repo, goal } = setupFlowRepo({
      gates: [
        { id: "green", command: `echo run >> ${shellQuote(probe.count)}` },
      ],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = committedSpike("probe-spike");
      await writeTask(runtime, file);
      harness.script((req, ctx) => {
        const report = path.join(req.cwd!, spikeReportPath("probe-spike"));
        fs.mkdirSync(path.dirname(report), { recursive: true });
        fs.writeFileSync(report, "# Finding\n");
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "answered the question",
          }),
        );
        return fakeTurnResult(req);
      });
      await runImplement(runtime, file);
      await runChecks(runtime, file);
      await runChecks(runtime, file);

      expect(runs(probe)).toBe(1);
      const records = await checksRecords(runtime, "probe-spike");
      // The implement turn already gates its tree; the explicit checks reuse it.
      expect(records.length).toBeGreaterThanOrEqual(2);
      expect(records.at(-1)!.reusedFrom).toBeDefined();
      for (const record of records) {
        const spikeCheck = record.checks?.find(
          (check) => check.name === SPIKE_REPORT_CHECK,
        );
        expect(spikeCheck?.ok).toBe(true);
      }
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(probe);
    }
  });
});
