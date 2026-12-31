import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { DASHBOARD_TOKEN_HEADER } from "../../src/dashboard/types.js";
import { writeStatus } from "../../src/kernel/status.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { offlinePrices } from "../helpers/price-source.js";
import { makeTmp } from "../helpers/tmp.js";
import { task } from "../kernel/helpers.js";
import {
  type DashboardFixture,
  fetchJson,
  makeDashboardFixture,
  type RunningFixture,
  startFixtureDashboard,
} from "./views-fixture.js";

let fixture: DashboardFixture;
let running: RunningFixture;

beforeAll(async () => {
  fixture = makeDashboardFixture();
  running = await startFixtureDashboard(fixture);
});

afterAll(async () => {
  await running?.handle.stop();
  if (fixture) removeTreeSync(fixture.root);
});

describe("dashboard views, assets and retirement", () => {
  it("serves concerns, steers, delivery, metrics and the landing overview", async () => {
    const concerns = await fetchJson<{
      concerns: Array<{ id?: string; kind?: string; taskSlug?: string }>;
      open: number;
      recorded: number;
    }>(running, "/api/concerns");
    expect(concerns.open).toBe(2);
    expect(concerns.recorded).toBe(4);
    expect(
      concerns.concerns.find((concern) => concern.taskSlug === "alpha")?.id,
    ).toBe("00002-i1-alpha-implement-r1#1");
    const debtOnly = await fetchJson<{ concerns: Array<{ id?: string }> }>(
      running,
      `/api/concerns?q=${encodeURIComponent("kind:debt")}`,
    );
    expect(debtOnly.concerns.map((concern) => concern.id)).toEqual([
      "00002-i1-alpha-implement-r1#1",
    ]);

    const steers = await fetchJson<{
      steers: Array<{ id: string; state: string; taskSlug?: string }>;
    }>(running, "/api/steers");
    expect(steers.steers.map((steer) => [steer.id, steer.state])).toEqual([
      ["s-waiting", "waiting"],
      ["s-answered", "answered"],
    ]);
    const waiting = await fetchJson<{ steers: Array<{ id: string }> }>(
      running,
      `/api/steers?q=${encodeURIComponent("state:waiting")}`,
    );
    expect(waiting.steers.map((steer) => steer.id)).toEqual(["s-waiting"]);

    const delivery = await fetchJson<{
      rows: Array<{ slug: string; state: string; label: string }>;
      satisfied: number;
      planned: number;
      tbd: number;
      epic: number;
    }>(running, "/api/delivery");
    expect(delivery).toMatchObject({
      satisfied: 1,
      planned: 1,
      tbd: 1,
      epic: 1,
    });
    expect(delivery.rows.find((row) => row.slug === "SlugEpic")).toMatchObject({
      state: "epic",
      label: "in epic",
    });
    const tbd = await fetchJson<{ rows: Array<{ slug: string }> }>(
      running,
      `/api/delivery?q=${encodeURIComponent("slug:SlugTbd")}`,
    );
    expect(tbd.rows.map((row) => row.slug)).toEqual(["SlugTbd"]);

    const metrics = await fetchJson<{
      cost: { harnessCostUsd: number };
      work: { turns: number };
      iterations: Array<{
        iteration: number;
        summary?: string;
        metrics?: Record<string, unknown>;
      }>;
      goalMetrics?: Record<string, unknown>;
      delivery: { total: number };
    }>(running, "/api/metrics");
    expect(metrics.cost.harnessCostUsd).toBe(1.5);
    expect(metrics.work.turns).toBe(4);
    expect(metrics.iterations.map((entry) => entry.iteration)).toEqual([1, 2]);
    expect(metrics.iterations[1]?.metrics).toEqual({
      turns: 2,
      mergedTasks: ["alpha"],
    });
    expect(metrics.goalMetrics).toEqual({ totalTurns: 4, costUsd: 1.5 });
    expect(metrics.delivery.total).toBe(4);

    const overview = await fetchJson<{
      counts: {
        tasks: { total: number; merged: number; open: number };
        records: { total: number; live: number; agents: number };
        transcripts: { total: number; live: number };
        concerns: { open: number; recorded: number };
      };
      activeTasks: Array<{ slug: string }>;
      liveAgents: Array<{ id: string }>;
      delivery: { total: number };
      spend: { harnessCostUsd: number; tokens: number };
      work: { turns: number };
      latestIteration: { iteration: number; hasSummary: boolean };
      architect: { summary: string };
      stop: { reason: string };
    }>(running, "/api/overview");
    expect(overview.counts.tasks).toMatchObject({
      total: 5,
      merged: 1,
      open: 3,
    });
    expect(overview.counts.records.live).toBe(2);
    expect(overview.counts.transcripts.live).toBeGreaterThanOrEqual(1);
    expect(overview.activeTasks.map((entry) => entry.slug)).toEqual([
      "beta",
      "gamma",
      "omega",
    ]);
    expect(overview.liveAgents.map((turn) => turn.id).sort()).toEqual([
      "00003-i1-beta-implement-r1",
      "00008-i2-pm-r1",
    ]);
    expect(overview.delivery.total).toBe(4);
    expect(overview.spend).toMatchObject({
      harnessCostUsd: 1.5,
      tokens: 350,
    });
    expect(overview.work.turns).toBe(4);
    expect(overview.latestIteration).toMatchObject({
      iteration: 2,
      hasSummary: true,
    });
    expect(overview.architect.summary).toBe("Arch summary");
    expect(overview.stop.reason).toBe("iteration-limit");
  });

  it("serves the SPA shell and bundled assets, without external or vendor requests", async () => {
    const headers = { [DASHBOARD_TOKEN_HEADER]: running.token };
    const page = await fetch(`${running.base}/`, { headers });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('id="root"');
    expect(html).not.toMatch(/https?:\/\//);

    const assetUrls = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
      .map((match) => match[1])
      .filter((url): url is string => url?.startsWith("./") === true)
      .map((url) => `/${url.replace(/^\.\//, "")}`);
    expect(assetUrls.length).toBeGreaterThanOrEqual(2);
    for (const assetUrl of assetUrls) {
      const asset = await fetch(`${running.base}${assetUrl}`, { headers });
      expect(asset.status).toBe(200);
    }

    const pico = await fetch(`${running.base}/vendor/pico.min.css`, {
      headers,
    });
    expect(pico.status).toBe(404);
    const chart = await fetch(`${running.base}/vendor/chart.umd.min.js`, {
      headers,
    });
    expect(chart.status).toBe(404);
  });

  it("no longer writes the retired static dashboard page or its assets", async () => {
    const root = makeTmp("dashboard-retired-");
    const goalDir = path.join(root, "goal");
    const store = createFolderStore(goalDir, undefined, {});
    try {
      await store.ensureLayout();
      await store.writeTask(task("t1"));
      await writeStatus({
        store,
        flows: {},
        priceSource: offlinePrices(root),
      });
      expect(fs.existsSync(path.join(goalDir, "status.json"))).toBe(true);
      expect(fs.existsSync(path.join(goalDir, "dashboard.html"))).toBe(false);
      expect(fs.existsSync(path.join(goalDir, "vendor"))).toBe(false);
    } finally {
      removeTreeSync(root);
    }
  });
});
