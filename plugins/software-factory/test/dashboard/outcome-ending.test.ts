import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  readRecords,
  taskRecordSummary,
} from "../../src/dashboard/record-reader.js";
import type {
  RecordView,
  TaskDetailView,
} from "../../src/dashboard/view-types.js";
import {
  type DashboardFixture,
  fetchJson,
  makeDashboardFixture,
  type RunningFixture,
  startFixtureDashboard,
} from "./views-fixture.js";
import { writeRecord } from "./views-fixture-files.js";

let fixture: DashboardFixture;
let running: RunningFixture;

const NO_COMMIT_ID = "00010-i2-alpha-implement-r2";
const DO_NOT_INTEGRATE_ID = "00011-i2-alpha-review-r3";
const INTEGRATE_ID = "00012-i2-alpha-merge-r3";

function writeEndingRecords(recordsDir: string): void {
  const agent = (seq: number, step: string) => ({
    iteration: 2,
    round: 2,
    actor: "agent",
    alias: "implementer",
    model: { id: "fake-model" },
    seq,
    slug: "alpha",
    step,
    startedAt: `2026-03-04T1${seq}:00:00.000Z`,
  });
  const ended = (seq: number) => ({
    endedAt: `2026-03-04T1${seq}:55:00.000Z`,
    ok: true,
  });
  writeRecord(recordsDir, NO_COMMIT_ID, agent(10, "implement"), ended(10), {
    version: 2,
    ending: {
      ending: "no-commit",
      why: "blocked",
      note: "Waiting on shared seam",
    },
    summary: "Blocked on shared seam",
    concerns: [],
    forward: [],
    changeSummary: "no changes",
  });
  writeRecord(recordsDir, DO_NOT_INTEGRATE_ID, agent(11, "review"), ended(11), {
    version: 2,
    ending: {
      ending: "do-not-integrate",
      wrong: "Cache flushes too early",
      wouldHelp: "Flush after commit",
    },
    summary: "Rejected cache flush",
    concerns: [],
    forward: [],
    verdict: "reject",
  });
  writeRecord(
    recordsDir,
    INTEGRATE_ID,
    agent(12, "merge"),
    { ...ended(12), commit: "def4567890abcdef" },
    {
      version: 2,
      ending: { ending: "integrate", upscope: "Retention metrics" },
      summary: "Merged alpha",
      concerns: [],
      forward: [],
    },
  );
}

beforeAll(async () => {
  fixture = makeDashboardFixture();
  writeEndingRecords(fixture.recordsDir);
  running = await startFixtureDashboard(fixture);
});

afterAll(async () => {
  await running?.handle.stop();
  if (fixture) removeTreeSync(fixture.root);
});

describe("dashboard task-ending outcomes", () => {
  it("reads ending outcomes without synthesizing a failed status", () => {
    const records = readRecords({ recordsDir: fixture.recordsDir });
    const noCommit = records.find((record) => record.id === NO_COMMIT_ID)!;
    expect(noCommit.outcome?.summary).toBe("Blocked on shared seam");
    expect(noCommit.outcome?.status).toBeUndefined();
    expect("status" in noCommit.outcome!).toBe(false);
    expect(noCommit.outcome?.ending).toEqual({
      ending: "no-commit",
      why: "blocked",
      note: "Waiting on shared seam",
    });
    const summary = taskRecordSummary(noCommit);
    expect(summary.outcomeStatus).toBeUndefined();
    expect(summary.outcomeEnding).toEqual(noCommit.outcome?.ending);

    const doNotIntegrate = records.find(
      (record) => record.id === DO_NOT_INTEGRATE_ID,
    )!;
    expect(doNotIntegrate.outcome?.status).toBeUndefined();
    expect(doNotIntegrate.outcome?.ending).toEqual({
      ending: "do-not-integrate",
      wrong: "Cache flushes too early",
      wouldHelp: "Flush after commit",
    });

    const integrate = records.find((record) => record.id === INTEGRATE_ID)!;
    expect(integrate.outcome?.status).toBeUndefined();
    expect(integrate.outcome?.ending).toEqual({
      ending: "integrate",
      upscope: "Retention metrics",
    });
  });

  it("serves and searches ending outcomes through the API", async () => {
    const byEnding = await fetchJson<{ records: RecordView[] }>(
      running,
      `/api/records?q=${encodeURIComponent("outcome.ending.ending:no-commit")}`,
    );
    expect(byEnding.records.map((record) => record.id)).toEqual([NO_COMMIT_ID]);
    expect(byEnding.records[0]?.outcome?.status).toBeUndefined();
    expect(byEnding.records[0]?.outcome?.ending).toEqual({
      ending: "no-commit",
      why: "blocked",
      note: "Waiting on shared seam",
    });

    const byWhy = await fetchJson<{ records: RecordView[] }>(
      running,
      `/api/records?q=${encodeURIComponent("outcome.ending.why:blocked")}`,
    );
    expect(byWhy.records.map((record) => record.id)).toEqual([NO_COMMIT_ID]);

    const byWouldHelp = await fetchJson<{ records: RecordView[] }>(
      running,
      `/api/records?q=${encodeURIComponent('outcome.ending.wouldHelp:"Flush after commit"')}`,
    );
    expect(byWouldHelp.records.map((record) => record.id)).toEqual([
      DO_NOT_INTEGRATE_ID,
    ]);

    const byIntegrate = await fetchJson<{ records: RecordView[] }>(
      running,
      `/api/records?q=${encodeURIComponent("outcome.ending:integrate")}`,
    );
    // The shared fixture's own task turns end with integrate too.
    expect(byIntegrate.records.map((record) => record.id)).toEqual([
      INTEGRATE_ID,
      "00004-i1-alpha-review-r2",
      "00002-i1-alpha-implement-r1",
    ]);

    const oldStyle = await fetchJson<{ records: RecordView[] }>(
      running,
      `/api/records?q=${encodeURIComponent("outcome.status:done")}`,
    );
    expect(oldStyle.records.some((record) => record.id === NO_COMMIT_ID)).toBe(
      false,
    );

    const detail = await fetchJson<TaskDetailView>(running, "/api/tasks/alpha");
    const detailRecord = detail.records.find(
      (record) => record.id === DO_NOT_INTEGRATE_ID,
    );
    expect(detailRecord?.outcome?.status).toBeUndefined();
    expect(detailRecord?.outcome?.ending).toEqual({
      ending: "do-not-integrate",
      wrong: "Cache flushes too early",
      wouldHelp: "Flush after commit",
    });
    const detailSummary = detail.task?.records.find(
      (record) => record.id === INTEGRATE_ID,
    );
    expect(detailSummary?.outcomeStatus).toBeUndefined();
    expect(detailSummary?.outcomeEnding).toEqual({
      ending: "integrate",
      upscope: "Retention metrics",
    });

    const agents = await fetchJson<{
      agents: Array<{ id: string; record: RecordView }>;
    }>(running, "/api/agents");
    const turn = agents.agents.find((entry) => entry.id === INTEGRATE_ID);
    expect(turn?.record.outcome?.status).toBeUndefined();
    expect(turn?.record.outcome?.ending).toEqual({
      ending: "integrate",
      upscope: "Retention metrics",
    });
  });
});
