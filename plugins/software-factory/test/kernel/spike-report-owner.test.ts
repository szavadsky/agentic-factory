import { describe, expect, it } from "bun:test";
import { depFindingsText } from "../../src/kernel/dep-findings.js";
import { spikeFindings } from "../../src/kernel/boundary-context.js";
import { appendFinish } from "../../src/kernel/record.js";
import {
  spikeFinding,
  spikeReportPath,
} from "../../src/kernel/spike-report.js";
import type { ArtifactStore, StepRecord } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { rec, task } from "./helpers.js";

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
        { slug: "probe", finding: report.trim() },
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
});
