import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { createFolderStore } from "../../src/kernel/store.js";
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
import { FIXTURE_TASK_TYPES } from "./views-fixture-files.js";

const ALPHA_IMPLEMENT_ID = "00002-i1-alpha-implement-r1";
const ESCAPED_ID = "00013-i2-alpha-implement-r3";

let fixture: DashboardFixture;
let running: RunningFixture;

beforeAll(async () => {
  fixture = makeDashboardFixture();
  fs.writeFileSync(
    path.join(
      fixture.recordsDir,
      ALPHA_IMPLEMENT_ID,
      "outcome",
      "implement.yaml",
    ),
    [
      "ending:",
      "  ending: integrate",
      "summary: Implemented alpha",
      "concerns:",
      "  - id: agent-written-id",
      "    kind: debt",
      "    text: Debt from alpha",
      "    evidence: src/a.ts",
      "  - kind: risk",
      "    text: Legacy fyi note",
      "    calibration: fyi",
      "forward: []",
      "changeSummary: add alpha",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(fixture.goalDir, "tasks", "broken.md"),
    "---\nslug: broken\ntitle: Broken task\ntype: unknown-type\ndeps: []\n---\n\nBroken body.\n",
  );
  const escapedDir = path.join(fixture.recordsDir, ESCAPED_ID);
  fs.mkdirSync(escapedDir, { recursive: true });
  fs.writeFileSync(
    path.join(escapedDir, "started.yaml"),
    [
      "seq: 13",
      "iteration: 2",
      "slug: alpha",
      "step: implement",
      "round: 3",
      "actor: agent",
      "startedAt: '2026-03-04T13:00:00.000Z'",
      "outcomePath: ../../escaped-outcome.yaml",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(fixture.recordsDir, "..", "escaped-outcome.yaml"),
    "status: done\nsummary: Escaped outcome\nconcerns: []\nforward: []\n",
  );
  running = await startFixtureDashboard(fixture);
});

afterAll(async () => {
  await running?.handle.stop();
  if (fixture) removeTreeSync(fixture.root);
});

describe("dashboard task facts", () => {
  it("uses kernel-normalized concern ids in the list, record views and store", async () => {
    const list = await fetchJson<{
      concerns: Array<{ id?: string; taskSlug?: string }>;
    }>(running, "/api/concerns");
    const alphaConcern = list.concerns.find(
      (concern) => concern.taskSlug === "alpha",
    );
    expect(alphaConcern?.id).toBe(`${ALPHA_IMPLEMENT_ID}#1`);

    const records = await fetchJson<{ records: RecordView[] }>(
      running,
      "/api/records",
    );
    const listed = records.records.find(
      (record) => record.id === ALPHA_IMPLEMENT_ID,
    )!;
    expect(listed.outcome?.concerns[0]?.id).toBe(alphaConcern?.id);
    expect(listed.outcome?.concerns[1]).toEqual({
      id: `${ALPHA_IMPLEMENT_ID}#2`,
      kind: "risk",
      text: "Legacy fyi note",
      open: false,
    });
    expect("calibration" in listed.outcome!.concerns[1]!).toBe(false);

    const detail = await fetchJson<TaskDetailView>(running, "/api/tasks/alpha");
    const inTask = detail.records.find(
      (record) => record.id === ALPHA_IMPLEMENT_ID,
    )!;
    expect(inTask.outcome?.concerns[0]?.id).toBe(alphaConcern?.id);
    expect(detail.openConcerns.map((concern) => concern.id)).toEqual([
      alphaConcern?.id,
    ]);

    const store = createFolderStore(
      fixture.goalDir,
      undefined,
      FIXTURE_TASK_TYPES,
      undefined,
      fixture.recordsDir,
    );
    const stored = (await store.listRecords()).find(
      (record) => record.slug === "alpha" && record.step === "implement",
    )!;
    expect(stored.outcome?.concerns[0]?.id).toBe(alphaConcern?.id);
    expect(stored.outcome?.concerns[1]).toMatchObject({
      id: `${ALPHA_IMPLEMENT_ID}#2`,
      kind: "risk",
      text: "Legacy fyi note",
      open: false,
    });
    expect("calibration" in stored.outcome!.concerns[1]!).toBe(false);

    const escaped = records.records.find((record) => record.id === ESCAPED_ID)!;
    expect(escaped.outcome).toBeUndefined();
  });

  it("parses task files through the kernel and keeps a broken file's error", async () => {
    const view = await fetchJson<{
      tasks: Array<{
        slug: string;
        kind?: string;
        flow?: string;
        order?: number;
        replaces?: string[];
        design?: string[];
        envNotes?: string[];
        missingDeps: string[];
        missingFile?: boolean;
        parseError?: string;
      }>;
    }>(running, "/api/tasks");

    const broken = view.tasks.find((task) => task.slug === "broken")!;
    expect(broken.parseError).toContain(
      'task "broken" has type "unknown-type": type "unknown-type" is not configured',
    );
    expect(broken.missingFile).toBeUndefined();

    const alpha = view.tasks.find((task) => task.slug === "alpha")!;
    expect(alpha).toMatchObject({
      kind: "development",
      flow: "implement-review",
      order: 2,
      replaces: ["old-alpha"],
      design: ["Design Alpha"],
      envNotes: ["Node 20"],
      missingDeps: ["external-dep"],
    });
    expect(alpha.parseError).toBeUndefined();

    const brokenDetail = await fetchJson<TaskDetailView>(
      running,
      "/api/tasks/broken",
    );
    expect(brokenDetail.task?.parseError).toBe(broken.parseError);
    expect(brokenDetail.task?.missingFile).toBeUndefined();
  });
});
