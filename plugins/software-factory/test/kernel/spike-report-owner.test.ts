import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { depFindingsText } from "../../src/kernel/dep-findings.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { spikeFindings } from "../../src/kernel/boundary-context.js";
import { appendFinish } from "../../src/kernel/record.js";
import { builtinPrompts } from "../../src/kernel/prompts.js";
import {
  checkSpikeReport,
  spikeFinding,
  spikeFindingDetail,
} from "../../src/kernel/spike-report.js";
import type { ArtifactStore, StepRecord } from "../../src/kernel/types.js";
import {
  headSha,
  sweepWorktrees,
  taskRepoWorktrees,
} from "../../src/kernel/worktree.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { rec, task } from "./helpers.js";
import {
  makeRepoSetRuntime,
  makeWorkspace,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";
import { integrated, outcome } from "./test-env.js";
import {
  SPIKE_REPORT_CHECK,
  spikeReportPath,
} from "../../src/kernel/spike-report-ref.js";

const spike = (slug: string) =>
  task(slug, { kind: "spike", flow: "spike", scope: ["spike area"] });

/** A record stub capturing the finish body, with a non-repo goal dir. */
function captureStore(appended: StepRecord[]): ArtifactStore {
  return {
    goalDir: makeTmp("owner-goal-"),
    appendRecord: async (_meta: unknown, body: Partial<StepRecord>) => {
      appended.push(
        rec(2, { slug: "probe", step: "finish", actor: "script", ...body }),
      );
    },
  } as unknown as ArtifactStore;
}

describe("spike report owner", () => {
  it("records the owning checkout and reads the finding back through the primary", async () => {
    const primary = createTmpRepo();
    const owner = createTmpRepo();
    try {
      const report = "# Finding\nFrom the owner.\n";
      owner.writeFile(spikeReportPath("probe"), report);
      const commit = owner.commit("report");
      const appended: StepRecord[] = [];
      const store = captureStore(appended);

      await appendFinish(
        store,
        [primary.dir, owner.dir],
        { iteration: 1, slug: "probe", round: 1 },
        spike("probe"),
        commit,
      );
      expect(appended[0]?.report).toBe(`${commit}:${spikeReportPath("probe")}`);
      expect(appended[0]?.reportRepo).toBe(owner.dir);
      expect(await spikeFinding(store, primary.dir, appended, "probe")).toBe(
        report.trim(),
      );
    } finally {
      primary.cleanup();
      owner.cleanup();
    }
  });

  it("a multi-repo spike landing in a secondary checkout records reportRepo and the boundary pack shows the finding", async () => {
    const primary = createTmpRepo();
    const secondary = createTmpRepo();
    try {
      const report = "# Finding\nSecondary wins.\n";
      secondary.writeFile(spikeReportPath("probe"), report);
      const commit = secondary.commit("report");
      const appended: StepRecord[] = [];
      const store = captureStore(appended);

      await appendFinish(
        store,
        [primary.dir, secondary.dir],
        { iteration: 1, slug: "probe", round: 1 },
        spike("probe"),
        commit,
      );
      expect(appended[0]?.reportRepo).toBe(secondary.dir);

      const tasks = [spike("probe")];
      expect(await spikeFindings(store, primary.dir, appended, tasks)).toEqual([
        {
          slug: "probe",
          finding: report.trim(),
          report: `${commit}:${spikeReportPath("probe")}`,
          reportRepo: secondary.dir,
          reportResolved: true,
        },
      ]);
      const dependent = task("dependent", { deps: ["probe"] });
      expect(
        await depFindingsText(store, primary.dir, appended, dependent, [
          ...tasks,
          dependent,
        ]),
      ).toBe(`- probe: ${report.trim()}`);
    } finally {
      primary.cleanup();
      secondary.cleanup();
    }
  });

  it("reads legacy records without reportRepo from the primary repo", async () => {
    const primary = createTmpRepo();
    try {
      const report = "# Finding\nLegacy.\n";
      primary.writeFile(spikeReportPath("probe"), report);
      const commit = primary.commit("report");
      const store = { goalDir: makeTmp("owner-legacy-") } as ArtifactStore;
      const records = [
        rec(2, {
          slug: "probe",
          step: "finish",
          actor: "script",
          report: `${commit}:${spikeReportPath("probe")}`,
        }),
      ];
      expect(await spikeFinding(store, primary.dir, records, "probe")).toBe(
        report.trim(),
      );
    } finally {
      primary.cleanup();
    }
  });

  it("keeps a finished spike with an unreadable sealed report explicit instead of dropping it", async () => {
    const repo = createTmpRepo();
    try {
      const commit = repo.git(["rev-parse", "HEAD"]).stdout.trim();
      const ref = `${commit}:${spikeReportPath("probe")}`;
      const store = { goalDir: makeTmp("owner-missing-") } as ArtifactStore;
      const finish = rec(2, {
        slug: "probe",
        step: "finish",
        actor: "script",
        report: ref,
        reportRepo: repo.dir,
      });
      const withSummary = [
        rec(1, {
          slug: "probe",
          step: "implement",
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "fallback summary",
          }),
        }),
        finish,
      ];
      // The reference's tree lacks the report: the sealed reference is
      // advertised as unresolved (reportResolved: false), and the outcome
      // summary remains the finding text.
      expect(
        await spikeFindingDetail(store, repo.dir, withSummary, "probe"),
      ).toEqual({
        finding: "fallback summary",
        report: ref,
        reportRepo: repo.dir,
        reportResolved: false,
      });
      expect(
        await spikeFindings(store, repo.dir, withSummary, [spike("probe")]),
      ).toEqual([
        {
          slug: "probe",
          finding: "fallback summary",
          report: ref,
          reportRepo: repo.dir,
          reportResolved: false,
        },
      ]);
      // No fallback text either: the finished spike stays listed, explicitly
      // carrying the unreadable reference instead of vanishing.
      expect(
        await spikeFindings(store, repo.dir, [finish], [spike("probe")]),
      ).toEqual([
        {
          slug: "probe",
          finding: "",
          report: ref,
          reportRepo: repo.dir,
          reportResolved: false,
        },
      ]);
    } finally {
      repo.cleanup();
    }
  });

  it("scans checkouts in order; the first carrier wins", async () => {
    const first = createTmpRepo();
    const second = createTmpRepo();
    try {
      const report = "# Finding\nShared.\n";
      first.writeFile(spikeReportPath("probe"), report);
      const commit = first.commit("report");
      second.git(["fetch", first.dir, commit]);

      const appendedA: StepRecord[] = [];
      await appendFinish(
        captureStore(appendedA),
        [first.dir, second.dir],
        { iteration: 1, slug: "probe", round: 1 },
        spike("probe"),
        commit,
      );
      expect(appendedA[0]?.reportRepo).toBe(first.dir);

      const appendedB: StepRecord[] = [];
      await appendFinish(
        captureStore(appendedB),
        [second.dir, first.dir],
        { iteration: 1, slug: "probe", round: 1 },
        spike("probe"),
        commit,
      );
      expect(appendedB[0]?.reportRepo).toBe(second.dir);
    } finally {
      first.cleanup();
      second.cleanup();
    }
  });

  it("checks every checkout at its own head in checkSpikeReport", async () => {
    const primary = createTmpRepo();
    const secondary = createTmpRepo();
    try {
      const slug = "probe";
      const primaryHead = primary.git(["rev-parse", "HEAD"]).stdout.trim();
      const blankHead = (() => {
        secondary.writeFile(spikeReportPath(slug), " \n\t\n");
        return secondary.commit("blank report");
      })();

      const blankCheck = await checkSpikeReport(
        [
          { worktree: primary.dir, commit: primaryHead },
          { worktree: secondary.dir, commit: blankHead },
        ],
        slug,
        builtinPrompts(),
      );
      expect(blankCheck.ok).toBe(false);
      expect(blankCheck.summary).toBe(
        `report is blank at ${spikeReportPath(slug)}`,
      );

      secondary.writeFile(spikeReportPath(slug), "# Finding\nSecondary.\n");
      const secondaryHead = secondary.commit("valid report");
      const greenCheck = await checkSpikeReport(
        [
          { worktree: primary.dir, commit: primaryHead },
          { worktree: secondary.dir, commit: secondaryHead },
        ],
        slug,
        builtinPrompts(),
      );
      expect(greenCheck.ok).toBe(true);
      expect(greenCheck.summary).toBe("pass");
    } finally {
      primary.cleanup();
      secondary.cleanup();
    }
  });

  it("production gate and finish resolve a secondary-only report under a divergent secondary head", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "green", command: "true" },
    ]);
    const [, sibling] = projects as [TmpRepo, TmpRepo];
    try {
      // Advance the secondary checkout so its head diverges from primary's history.
      sibling.writeFile("divergent.txt", "secondary-only history\n");
      sibling.commit("divergent secondary head");

      const report = "# Finding\nCommitted solely in secondary checkout.\n";
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRepoSetRuntime(projects, goal, {
        fake: harness,
      });
      const probe = spike("probe");
      const dependent = task("dependent", { deps: ["probe"] });
      await runtime.store.writeTask(probe);

      let secondaryHead = "";
      harness.script(async (req, ctx) => {
        const worktrees = await taskRepoWorktrees(runtime, "probe", req.cwd);
        const secondaryWt = worktrees[1]!.path;
        const file = path.join(secondaryWt, spikeReportPath("probe"));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, report, "utf8");
        sibling.git(["add", "-A"], { cwd: secondaryWt });
        sibling.git(["commit", "-m", "secondary spike report"], {
          cwd: secondaryWt,
        });
        secondaryHead = await headSha(secondaryWt);
        ctx.writeOutcome(integrated({ summary: "secondary spike done" }));
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "approved",
            verdict: "approve",
            changeSummary: "approve secondary spike",
          }),
        );
        return fakeTurnResult(req);
      });

      await runDispatch(runtime, { iteration: 1 });

      const records = (await runtime.store.listRecords()).filter(
        (r) => r.slug === "probe" && r.endedAt,
      );
      expect(
        records.filter((r) => r.step !== "commit").map((r) => r.step),
      ).toEqual(["implement", "checks", "review", "finish"]);

      const checks = records.find((r) => r.step === "checks")!;
      expect(checks.ok).toBe(true);
      const reportCheck = checks.checks!.find(
        (c) => c.name === SPIKE_REPORT_CHECK,
      );
      expect(reportCheck?.ok).toBe(true);
      expect(reportCheck?.summary).toBe("pass");

      const finish = records.find((r) => r.step === "finish")!;
      expect(finish.ok).toBe(true);
      expect(finish.commit).not.toBe(secondaryHead);
      expect(finish.report).toBe(
        `${secondaryHead}:${spikeReportPath("probe")}`,
      );
      expect(finish.reportRepo).toBe(runtime.repoPaths[1]!.goalCheckout);

      // Readers resolve the secondary owner even after task worktrees are swept.
      await sweepWorktrees(runtime);
      expect(
        await spikeFinding(
          runtime.store,
          runtime.paths.repoRoot,
          records,
          "probe",
        ),
      ).toBe(report.trim());
      expect(
        await spikeFindings(runtime.store, runtime.paths.repoRoot, records, [
          probe,
        ]),
      ).toEqual([
        {
          slug: "probe",
          finding: report.trim(),
          report: finish.report,
          reportRepo: finish.reportRepo,
          reportResolved: true,
        },
      ]);
      expect(
        await depFindingsText(
          runtime.store,
          runtime.paths.repoRoot,
          records,
          dependent,
          [probe, dependent],
        ),
      ).toBe(`- probe: ${report.trim()}`);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  });
});
