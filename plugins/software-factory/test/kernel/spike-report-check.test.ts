import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeFileSync } from "../../src/core/fs-retry.js";
import { git } from "../../src/core/git/exec.js";
import {
  type FakeHarness,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import {
  spikeAnswer,
  spikeFindings,
} from "../../src/kernel/boundary-context.js";
import { formatCause } from "../../src/kernel/cause.js";
import { depFindingsText } from "../../src/kernel/dep-findings.js";
import { builtinPrompts, loadPromptLibrary } from "../../src/kernel/prompts.js";
import { appendFinish } from "../../src/kernel/record.js";
import {
  checkSpikeReport,
  spikeFinding,
} from "../../src/kernel/spike-report.js";
import type {
  ArtifactStore,
  KernelRuntime,
  StepRecord,
} from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { stateOf } from "./continuation-helpers.js";
import { rec, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  scriptSettler,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { integrated, outcome } from "./test-env.js";
import {
  SPIKE_REPORT_CHECK,
  spikeReportPath,
} from "../../src/kernel/spike-report-ref.js";

const spike = (slug: string) =>
  task(slug, { kind: "spike", flow: "spike", scope: ["spike area"] });

/** Scripts an implement turn: writes the report (or nothing) and reports done. */
function implementTurn(
  harness: FakeHarness,
  slug: string,
  summary: string,
  report?: string,
): void {
  harness.script((req, ctx) => {
    if (report !== undefined) {
      const file = path.join(req.cwd!, spikeReportPath(slug));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, report, "utf8");
    }
    ctx.writeOutcome(integrated({ summary }));
    return fakeTurnResult(req);
  });
}

function approveTurn(harness: FakeHarness): void {
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "finding holds",
        verdict: "approve",
        changeSummary: "approve finding",
      }),
    );
    return fakeTurnResult(req);
  });
}

async function stepsOf(
  runtime: KernelRuntime,
  slug: string,
): Promise<StepRecord[]> {
  return (await runtime.store.listRecords()).filter(
    (r) => r.slug === slug && r.endedAt,
  );
}

const names = (records: StepRecord[]) =>
  records.filter((r) => r.step !== "commit").map((r) => r.step);

describe("spike report check", () => {
  spikeReportCheckPart1();
  spikeReportCheckPart2();
  spikeReportCheckPart3();
  spikeReportCheckPart4();
  spikeReportCheckPart5();
});

describe("checkSpikeReport", () => {
  const slug = "probe";
  const reportPath = spikeReportPath(slug);
  const lib = builtinPrompts();

  async function commitFile(dir: string, content: string): Promise<string> {
    const file = path.join(dir, reportPath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, "utf8");
    await git(dir, ["add", "-A"]);
    await git(dir, ["commit", "-m", "report"]);
    return (await git(dir, ["rev-parse", "HEAD"])).stdout.trim();
  }

  it("renders the fix instruction through the supplied prompt library", async () => {
    const { repo } = setupFlowRepo();
    try {
      const base = (await git(repo.dir, ["rev-parse", "HEAD"])).stdout.trim();
      const prompts = loadPromptLibrary({
        builtinDir: makeTmp("factory-spike-report-prompts-"),
        overrides: { "spike-report-gate": "{{ summary }}: custom instruction" },
      });
      const check = await checkSpikeReport(repo.dir, slug, base, prompts);
      expect(check.output).toBe(
        `no report committed at ${reportPath}: custom instruction`,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("is red for a whitespace-only committed report", async () => {
    const { repo } = setupFlowRepo();
    try {
      const commit = await commitFile(repo.dir, " \n\t\n");
      const check = await checkSpikeReport(repo.dir, slug, commit, lib);
      expect(check.ok).toBe(false);
      expect(check.summary).toBe(`report is blank at ${reportPath}`);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("reads the commit's tree, not the working directory", async () => {
    const { repo } = setupFlowRepo();
    try {
      const base = (await git(repo.dir, ["rev-parse", "HEAD"])).stdout.trim();
      const file = path.join(repo.dir, reportPath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "# Finding\nuncommitted\n", "utf8");
      const check = await checkSpikeReport(repo.dir, slug, base, lib);
      expect(check.ok).toBe(false);
      expect(check.summary).toBe(`no report committed at ${reportPath}`);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("fails loudly when git cannot read the commit", async () => {
    const { repo } = setupFlowRepo();
    try {
      await expect(
        checkSpikeReport(repo.dir, slug, "not-a-commit", lib),
      ).rejects.toThrow(/show/);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("committed report reads route through the owning repo", () => {
  it("reads the finish record, dep findings, boundary answer and findings from the repo, not a non-repo goal dir", async () => {
    const repo = createTmpRepo();
    try {
      const report = "# Finding\nFrom the repo.\n";
      repo.writeFile(spikeReportPath("probe"), report);
      const commit = repo.commit("report");
      const appended: StepRecord[] = [];
      const store = {
        goalDir: makeTmp("folder-goal-"),
        appendRecord: async (_meta: unknown, body: Partial<StepRecord>) => {
          appended.push(
            rec(2, { slug: "probe", step: "finish", actor: "script", ...body }),
          );
        },
      } as unknown as ArtifactStore;

      await appendFinish(
        store,
        [repo.dir],
        { iteration: 1, slug: "probe", round: 1 },
        spike("probe"),
        commit,
      );
      expect(appended[0]?.report).toBe(`${commit}:${spikeReportPath("probe")}`);
      expect(appended[0]?.reportRepo).toBe(repo.dir);

      const tasks = [spike("probe"), task("dependent", { deps: ["probe"] })];
      expect(
        await depFindingsText(store, repo.dir, appended, tasks[1]!, tasks),
      ).toBe(`- probe: ${report.trim()}`);
      expect(
        (await spikeFindings(store, repo.dir, appended, [tasks[0]!]))[0]
          ?.finding,
      ).toBe(report.trim());
      expect(
        await spikeAnswer(store, repo.dir, appended, { tasks: {} } as never, [
          tasks[0]!,
        ]),
      ).toBe(`probe: ${report.trim()}`);
    } finally {
      repo.cleanup();
    }
  });
});

describe("spikeFinding", () => {
  const scope1 = spikeFindingPart1();
  spikeFindingPart2(scope1);
  spikeFindingPart3(scope1);
});

function spikeFindingPart1() {
  const withOutcome = (summary: string): StepRecord[] => [
    rec(1, {
      slug: "probe",
      step: "implement",
      outcome: outcome({ ending: { ending: "integrate" }, summary }),
    }),
  ];
  const withReport = (ref: string): StepRecord[] => [
    rec(2, { slug: "probe", step: "finish", actor: "script", report: ref }),
  ];
  const storeWith = (report?: string) => {
    const goalDir = makeTmp("spike-finding-");
    if (report !== undefined) {
      fs.mkdirSync(path.join(goalDir, "finish/probe"), { recursive: true });
      fs.writeFileSync(path.join(goalDir, "finish/probe/report.md"), report);
    }
    return { goalDir } as ArtifactStore;
  };
  const refOf = (commit: string) => `${commit}:${spikeReportPath("probe")}`;

  it("reads the report its finish record references through the commit", async () => {
    const repo = createTmpRepo();
    try {
      const report = "# Finding\nCursor wins.\n";
      repo.writeFile(spikeReportPath("probe"), report);
      const commit = repo.commit("report");
      // Only the commit carries the finding; the working tree lost it.
      removeFileSync(path.join(repo.dir, spikeReportPath("probe")));
      const store = storeWith();

      expect(
        await spikeFinding(store, repo.dir, withReport(refOf(commit)), "probe"),
      ).toBe(report.trim());
    } finally {
      repo.cleanup();
    }
  });

  return { withOutcome, withReport, storeWith, refOf };
}

function spikeFindingPart2(scope: ReturnType<typeof spikeFindingPart1>) {
  const { withReport, refOf, storeWith, withOutcome } = scope;
  it("prefers the finish record's reference over a legacy copy", async () => {
    const repo = createTmpRepo();
    try {
      const committed = "# Finding\nBy commit.\n";
      repo.writeFile(spikeReportPath("probe"), committed);
      const commit = repo.commit("report");
      fs.mkdirSync(path.join(repo.dir, "finish/probe"), { recursive: true });
      fs.writeFileSync(
        path.join(repo.dir, "finish/probe/report.md"),
        "# Finding\nLegacy copy.\n",
      );
      const store = storeWith();

      expect(
        await spikeFinding(store, repo.dir, withReport(refOf(commit)), "probe"),
      ).toBe(committed.trim());
    } finally {
      repo.cleanup();
    }
  });

  it("reads a legacy finish/ copy for a spike that sealed none", async () => {
    const store = storeWith("# Finding\nCursor wins.\n");
    expect(
      await spikeFinding(store, "/nonexistent", withOutcome("short"), "probe"),
    ).toBe("# Finding\nCursor wins.");
  });

  it("falls back to the outcome summary when a reference's tree lacks the report", async () => {
    const repo = createTmpRepo();
    try {
      const commit = repo.git(["rev-parse", "HEAD"]).stdout.trim();
      const store = storeWith();
      const records = [
        ...withOutcome("legacy summary"),
        ...withReport(refOf(commit)),
      ];
      expect(await spikeFinding(store, repo.dir, records, "probe")).toBe(
        "legacy summary",
      );
    } finally {
      repo.cleanup();
    }
  });
}

function spikeFindingPart3(scope: ReturnType<typeof spikeFindingPart1>) {
  const { storeWith, withOutcome } = scope;
  it("falls back to the implement outcome summary for a legacy spike", async () => {
    expect(
      await spikeFinding(
        storeWith(),
        "/nonexistent",
        withOutcome("legacy summary"),
        "probe",
      ),
    ).toBe("legacy summary");
  });

  it("is undefined when there is neither a report nor an outcome", async () => {
    expect(
      await spikeFinding(storeWith(), "/nonexistent", [], "probe"),
    ).toBeUndefined();
  });
}

function spikeReportCheckPart1() {
  it("sends a spike that committed no report to a gate-fix turn, not review", async () => {
    await runDispatchScenario({
      tasks: [spike("no-report")],
      script: (harness) => {
        implementTurn(harness, "no-report", "looked around");
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "the missing report is the task's; fix it",
                verdict: "changes",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "stopped-task-settler" }) },
        );
        implementTurn(harness, "no-report", "wrote it down", "# Finding\nA.\n");
        approveTurn(harness);
      },
      assert: async ({ runtime }) => {
        const records = await stepsOf(runtime, "no-report");
        expect(names(records)).toEqual([
          "implement",
          "checks",
          "stopped-task-settler",
          "implement",
          "checks",
          "review",
          "finish",
        ]);
        const [red, green] = records.filter((r) => r.step === "checks");
        expect(red!.ok).toBe(false);
        const missing = red!.checks!.find((c) => c.name === SPIKE_REPORT_CHECK);
        expect(missing!.ok).toBe(false);
        expect(missing!.summary).toContain(spikeReportPath("no-report"));
        expect(
          green!.checks!.find((c) => c.name === SPIKE_REPORT_CHECK)!.ok,
        ).toBe(true);
      },
    });
  });
}

function spikeReportCheckPart2() {
  it("parks after the gate-fix rounds run out and names the report path", async () => {
    await runDispatchScenario({
      tasks: [spike("never")],
      script: (harness, ctx) => {
        for (const n of [1, 2, 3, 4]) {
          implementTurn(
            harness,
            "never",
            `attempt ${n}`,
            n === 4 ? "  \n\t\n" : undefined,
          );
        }
        scriptSettler(harness, {
          summary: "the report is empty; the spike cannot ship",
          verdict: "reject",
        });
        scriptStallLeave(harness, ["never"], undefined, () => ctx.runtime);
      },
      assert: async ({ runtime }) => {
        const parked = (await stateOf(runtime)).tasks.never!;
        expect(parked.status).toBe("parked");
        expect(parked.cause?.kind).toBe("gates");
        expect(formatCause(parked.cause!)).toContain(
          `${SPIKE_REPORT_CHECK} (${spikeReportPath("never")})`,
        );
        expect(names(await stepsOf(runtime, "never"))).not.toContain("review");
      },
    });
  });
}

function spikeReportCheckPart3() {
  it("lets a spike with a non-empty committed report reach review", async () => {
    await runDispatchScenario({
      tasks: [spike("reported")],
      script: (harness) => {
        implementTurn(harness, "reported", "done", "# Finding\nB.\n");
        approveTurn(harness);
      },
      assert: async ({ runtime }) => {
        const records = await stepsOf(runtime, "reported");
        expect(names(records)).toEqual([
          "implement",
          "checks",
          "review",
          "finish",
        ]);
        const checks = records.find((r) => r.step === "checks")!;
        expect(checks.ok).toBe(true);
        expect(checks.checks!.map((c) => c.name)).toContain(SPIKE_REPORT_CHECK);
      },
    });
  });
}

function spikeReportCheckPart4() {
  it("adds no spike-report check to a development task", async () => {
    await runDispatchScenario({
      tasks: [task("dev", { scope: ["dev.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "dev.txt"), "dev\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "built",
              changeSummary: "add dev.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        approveTurn(harness);
      },
      assert: async ({ runtime }) => {
        const checks = (await stepsOf(runtime, "dev")).filter(
          (r) => r.step === "checks",
        );
        expect(checks.length).toBeGreaterThan(0);
        for (const record of checks) {
          expect(record.checks!.map((c) => c.name)).not.toContain(
            SPIKE_REPORT_CHECK,
          );
        }
      },
    });
  });
}

function spikeReportCheckPart5() {
  it("references the report's commit in the finish record and copies nothing", async () => {
    const report = "# Finding\nSealed\n";
    await runDispatchScenario({
      tasks: [spike("sealed")],
      script: (harness) => {
        implementTurn(harness, "sealed", "done", report);
        approveTurn(harness);
      },
      assert: async ({ runtime }) => {
        const records = await stepsOf(runtime, "sealed");
        const finish = records.find((r) => r.step === "finish")!;
        expect(finish.report).toBe(
          `${finish.commit}:${spikeReportPath("sealed")}`,
        );
        expect(
          await spikeFinding(
            runtime.store,
            runtime.paths.repoRoot,
            records,
            "sealed",
          ),
        ).toBe(report.trim());
        expect(
          fs.existsSync(
            path.join(runtime.store.goalDir, "finish/sealed/report.md"),
          ),
        ).toBe(false);
      },
    });
  });
}
