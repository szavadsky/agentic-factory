import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  type DashboardFixture,
  fetchJson,
  makeDashboardFixture,
  type RunningFixture,
  startFixtureDashboard,
} from "./views-fixture.js";

let fixture: DashboardFixture;
let running: RunningFixture;
let statusFile: string;
let originalStatus: string;

beforeAll(async () => {
  fixture = makeDashboardFixture();
  running = await startFixtureDashboard(fixture);
  statusFile = path.join(fixture.goalDir, "status.json");
  originalStatus = fs.readFileSync(statusFile, "utf8");
});

afterEach(() => {
  fs.writeFileSync(statusFile, originalStatus);
});

afterAll(async () => {
  await running?.handle.stop();
  if (fixture) removeTreeSync(fixture.root);
});

interface OverviewShape {
  status: {
    tasks: { superseded: unknown[]; merged: unknown[] };
    openConcerns: Array<Record<string, unknown>>;
    leases?: {
      holds: Array<{ semaphores: Array<{ tier?: number }> }>;
      waiting: Array<{ semaphores: Array<{ tier?: number }> }>;
    };
    [key: string]: unknown;
  } | null;
  statusError?: string;
  counts: {
    tasks: { merged: number; total: number; open: number };
    concerns: { open: number; recorded: number };
    steers: { total: number; waiting: number; answered: number };
  };
  delivery: { total: number };
}

interface TasksShape {
  tasks: Array<{ slug: string; status: string; statusGroup: string }>;
}

describe("dashboard status.json shape handling", () => {
  it("normalizes older status snapshots with a missing task group", async () => {
    const status = JSON.parse(originalStatus) as {
      tasks: Record<string, unknown>;
    };
    delete status.tasks.superseded;
    fs.writeFileSync(statusFile, JSON.stringify(status));

    const overview = await fetchJson<OverviewShape>(running, "/api/overview");
    expect(overview.statusError).toBeUndefined();
    expect(overview.status?.tasks.superseded).toEqual([]);
    expect(overview.counts.tasks.merged).toBe(1);

    const tasks = await fetchJson<TasksShape>(running, "/api/tasks");
    expect(tasks.tasks.find((task) => task.slug === "alpha")).toMatchObject({
      status: "merged",
      statusGroup: "merged",
    });
  });

  it("degrades to statusError for an empty or wrong-shaped status.json", async () => {
    fs.writeFileSync(statusFile, "{}");
    const emptyOverview = await fetchJson<OverviewShape>(
      running,
      "/api/overview",
    );
    expect(emptyOverview.status).toBeNull();
    expect(emptyOverview.statusError).toContain("tasks");
    expect(emptyOverview.counts.tasks.total).toBe(4);

    const emptyTasks = await fetchJson<TasksShape>(running, "/api/tasks");
    expect(emptyTasks.tasks.map((task) => task.slug)).toEqual([
      "alpha",
      "beta",
      "delta",
      "gamma",
    ]);
    expect(
      emptyTasks.tasks.find((task) => task.slug === "alpha")?.statusGroup,
    ).toBe("unknown");

    fs.writeFileSync(
      statusFile,
      JSON.stringify({
        tasks: { open: "not-an-array" },
        openConcerns: [{ source: "architect r1" }],
        steers: [],
      }),
    );
    const wrongShapeOverview = await fetchJson<OverviewShape>(
      running,
      "/api/overview",
    );
    expect(wrongShapeOverview.status).toBeNull();
    expect(wrongShapeOverview.statusError).toContain("tasks.open");

    fs.writeFileSync(
      statusFile,
      JSON.stringify({
        tasks: {
          open: [],
          merged: [],
          finished: [],
          parked: [],
          superseded: [],
          cancelled: [],
        },
        openConcerns: "not-an-array",
        steers: [],
      }),
    );
    const badListOverview = await fetchJson<OverviewShape>(
      running,
      "/api/overview",
    );
    expect(badListOverview.status).toBeNull();
    expect(badListOverview.statusError).toContain("openConcerns");

    const badListTasks = await fetchJson<TasksShape>(running, "/api/tasks");
    expect(badListTasks.tasks.length).toBe(4);
  });

  it("normalizes legacy calibration and retired acceptedSyncDrops while keeping overview counts", async () => {
    const status = JSON.parse(originalStatus) as Record<string, unknown> & {
      openConcerns?: Array<Record<string, unknown>>;
    };
    const openConcerns = status.openConcerns ?? [];
    status.openConcerns = openConcerns;
    for (const concern of openConcerns) concern.calibration = "architect";
    status.acceptedSyncDrops = [{ revision: "legacy-sync" }];
    fs.writeFileSync(statusFile, JSON.stringify(status));

    const overview = await fetchJson<OverviewShape>(running, "/api/overview");
    expect(overview.statusError).toBeUndefined();
    expect(overview.status).not.toBeNull();
    expect(overview.counts.tasks).toMatchObject({
      total: 5,
      merged: 1,
      open: 3,
    });
    expect(overview.counts.concerns.open).toBe(2);
    expect(overview.counts.steers.total).toBe(2);
    expect(overview.delivery.total).toBe(4);

    const statusJson = JSON.stringify(overview.status);
    expect(statusJson).not.toContain('"calibration"');
    expect(statusJson).not.toContain('"acceptedSyncDrops"');

    const concerns = await fetchJson<{
      open: number;
      concerns: Array<Record<string, unknown>>;
    }>(running, "/api/concerns");
    expect(concerns.open).toBe(2);
    expect(concerns.concerns.length).toBe(2);
  });

  it("normalizes legacy semaphore lease entries without a tier", async () => {
    const status = JSON.parse(originalStatus) as Record<string, unknown> & {
      leases?: unknown;
    };
    type LegacySemaphore = {
      scope: string;
      name: string;
      max: number;
      tier?: number;
      declaredIn: string;
    };
    const semaphore = (): LegacySemaphore => ({
      scope: "repo",
      name: "gate",
      max: 1,
      tier: 5,
      declaredIn: "process.yaml",
    });
    const lease = (id: number) => ({
      id,
      ownerPid: 123,
      priority: 0,
      enqueuedAt: 1,
      waitMs: 0,
      semaphores: [semaphore()],
    });
    const leases = {
      holds: [lease(1)],
      waiting: [lease(2)],
      conflicts: [],
    };
    for (const entry of [...leases.holds, ...leases.waiting]) {
      for (const sem of entry.semaphores) delete sem.tier;
    }
    status.leases = leases;
    fs.writeFileSync(statusFile, JSON.stringify(status));

    const overview = await fetchJson<OverviewShape>(running, "/api/overview");
    expect(overview.statusError).toBeUndefined();
    expect(overview.status?.leases?.holds[0]?.semaphores[0]?.tier).toBe(0);
    expect(overview.status?.leases?.waiting[0]?.semaphores[0]?.tier).toBe(0);
  });
});
