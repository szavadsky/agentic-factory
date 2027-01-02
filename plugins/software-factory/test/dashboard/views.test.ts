import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { buildReportsView } from "../../src/dashboard/reports-view.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";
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

describe("dashboard read-only API lists", () => {
  it("refuses unauthenticated API reads", async () => {
    const response = await fetch(`${running.base}/api/tasks`);
    expect(response.status).toBe(403);
  });

  it("serves tasks as hierarchy and dependency graph with links and search", async () => {
    const body = await fetchJson<{
      tasks: Array<{
        slug: string;
        status: string;
        statusGroup: string;
        deps: string[];
        dependents: string[];
        missingDeps: string[];
        records: Array<{ step: string; outcomeStatus?: string }>;
        missingFile?: boolean;
      }>;
      hierarchy: {
        epics: Array<{
          name: string;
          milestones: Array<{ name: string; tasks: Array<{ slug: string }> }>;
        }>;
      };
      graph: {
        nodes: Array<{ id: string; kind: string }>;
        edges: Array<{ from: string; to: string }>;
      };
      milestones: Array<{ name: string; title?: string; tasks: string[] }>;
      counts: Record<string, number>;
    }>(running, "/api/tasks");
    expect(body.tasks.map((task) => task.slug)).toEqual([
      "alpha",
      "beta",
      "delta",
      "gamma",
      "omega",
    ]);
    const alpha = body.tasks.find((task) => task.slug === "alpha")!;
    expect(alpha.status).toBe("merged");
    expect(alpha.statusGroup).toBe("merged");
    expect(alpha.deps).toEqual(["beta", "m2", "external-dep"]);
    expect(alpha.dependents).toEqual(["gamma"]);
    expect(alpha.missingDeps).toEqual(["external-dep"]);
    expect(alpha.records.map((record) => record.step)).toEqual([
      "implement",
      "review",
      "merge",
    ]);
    expect(body.tasks.find((task) => task.slug === "omega")?.missingFile).toBe(
      true,
    );
    const core = body.hierarchy.epics.find((epic) => epic.name === "core")!;
    expect(
      core.milestones
        .find((milestone) => milestone.name === "m1")
        ?.tasks.map((task) => task.slug),
    ).toEqual(["alpha", "beta"]);
    expect(body.graph.edges).toEqual(
      expect.arrayContaining([
        { id: "alpha->beta", from: "alpha", to: "beta" },
        { id: "alpha->m2", from: "alpha", to: "m2" },
        { id: "alpha->external-dep", from: "alpha", to: "external-dep" },
        { id: "gamma->alpha", from: "gamma", to: "alpha" },
      ]),
    );
    expect(body.graph.nodes.find((node) => node.id === "m2")?.kind).toBe(
      "milestone",
    );
    expect(
      body.graph.nodes.find((node) => node.id === "external-dep")?.kind,
    ).toBe("external");
    expect(
      body.milestones.find((milestone) => milestone.name === "m1"),
    ).toMatchObject({ title: "First milestone", tasks: ["alpha", "beta"] });
    expect(body.counts.merged).toBe(1);
    expect(body.counts.open).toBe(3);

    const regex = await fetchJson<{ tasks: Array<{ slug: string }> }>(
      running,
      `/api/tasks?q=${encodeURIComponent("slug:/^alpha$/")}`,
    );
    expect(regex.tasks.map((task) => task.slug)).toEqual(["alpha"]);

    const mergeRecords = await fetchJson<{
      records: Array<{ id: string }>;
    }>(running, `/api/records?q=${encodeURIComponent("step:merge")}`);
    expect(mergeRecords.records.map((record) => record.id)).toEqual([
      "00005-i1-alpha-merge-r2",
    ]);

    const statusQuery = await fetchJson<{ tasks: Array<{ slug: string }> }>(
      running,
      `/api/tasks?q=${encodeURIComponent("status:parked")}`,
    );
    expect(statusQuery.tasks.map((task) => task.slug)).toEqual(["delta"]);

    const fullTextQuery = await fetchJson<{ tasks: Array<{ slug: string }> }>(
      running,
      `/api/tasks?q=${encodeURIComponent("Done-when")}`,
    );
    expect(fullTextQuery.tasks.map((task) => task.slug)).toEqual(["alpha"]);

    await fetchJson(running, "/api/tasks?q=%2Funclosed", 400);
  });

  it("filters the all-records list by field, text and regex expressions", async () => {
    const verdict = await fetchJson<{
      records: Array<{
        id: string;
        step: string;
        outcome?: { verdict?: string };
      }>;
    }>(
      running,
      `/api/records?q=${encodeURIComponent("outcome.verdict:approve")}`,
    );
    expect(verdict.records.map((record) => record.id)).toEqual([
      "00004-i1-alpha-review-r2",
    ]);

    const text = await fetchJson<{ records: Array<{ id: string }> }>(
      running,
      `/api/records?q=${encodeURIComponent('"Implemented alpha"')}`,
    );
    expect(text.records.map((record) => record.id)).toEqual([
      "00002-i1-alpha-implement-r1",
    ]);

    const regex = await fetchJson<{ records: Array<{ id: string }> }>(
      running,
      `/api/records?q=${encodeURIComponent("step:/^merge$/")}`,
    );
    expect(regex.records.map((record) => record.id)).toEqual([
      "00005-i1-alpha-merge-r2",
    ]);

    for (const query of [
      "https://example.com/x",
      "/tmp/foo",
      "C:/x",
      "path:/tmp/foo",
      "/\\/tmp\\/foo/",
      "path:/\\/tmp\\/foo/",
    ]) {
      await fetchJson(
        running,
        `/api/records?q=${encodeURIComponent(query)}`,
        200,
      );
    }

    await fetchJson(running, "/api/records?q=%2Funclosed", 400);
  });

  it("renders every agent outcome and linked concerns in task details", async () => {
    const body = await fetchJson<{
      task: { slug: string; body: string; title: string };
      records: Array<{
        id: string;
        step: string;
        alias?: string;
        outcome?: {
          status?: string;
          ending?: { ending: string };
          summary: string;
          concerns: Array<{ id: string }>;
        };
        transcriptId?: string;
      }>;
      openConcerns: Array<{ id?: string; taskSlug?: string }>;
    }>(running, "/api/tasks/alpha");
    expect(body.task).toMatchObject({ slug: "alpha", title: "Alpha task" });
    expect(body.task.body).toContain("**alpha** body text");
    expect(body.records.map((record) => record.step)).toEqual([
      "implement",
      "review",
      "merge",
    ]);
    const implement = body.records.find(
      (record) => record.step === "implement",
    )!;
    expect(implement.outcome?.summary).toBe("Implemented alpha");
    expect(implement.outcome?.concerns[0]?.id).toBe(
      "00002-i1-alpha-implement-r1#1",
    );
    expect(implement.transcriptId).toBe("launch-1/fake/sess-alpha");
    expect(
      body.records.find((record) => record.step === "review")?.outcome,
    ).toMatchObject({ verdict: "approve", ending: { ending: "integrate" } });
    expect(body.openConcerns.map((concern) => concern.id)).toEqual([
      "00002-i1-alpha-implement-r1#1",
    ]);

    await fetchJson(running, "/api/tasks/missing", 404);
  });

  it("lists goal-level agents outside task flows and live agents", async () => {
    const body = await fetchJson<{
      agents: Array<{
        id: string;
        flow: string;
        role: string;
        taskSlug?: string;
      }>;
      live: Array<{ id: string; record: { live: boolean } }>;
      outsideTaskFlow: Array<{ id: string; role: string }>;
      roles: Array<{ role: string; count: number; live: number }>;
    }>(running, "/api/agents");
    expect(body.outsideTaskFlow.map((turn) => turn.id).sort()).toEqual([
      "00001-i1-architect-r1",
      "00007-i1-pm-r1",
      "00008-i2-pm-r1",
      "00009-i1-scout-r1",
    ]);
    expect(body.live.map((turn) => turn.id).sort()).toEqual([
      "00003-i1-beta-implement-r1",
      "00008-i2-pm-r1",
    ]);
    expect(
      body.agents.find((turn) => turn.id === "00002-i1-alpha-implement-r1")
        ?.taskSlug,
    ).toBe("alpha");
    expect(body.roles.find((entry) => entry.role === "pm")).toMatchObject({
      count: 2,
      live: 1,
    });

    const filtered = await fetchJson<{
      agents: Array<{ role: string; id: string }>;
    }>(running, `/api/agents?q=${encodeURIComponent("role:scout")}`);
    expect(filtered.agents.map((turn) => turn.id)).toEqual([
      "00009-i1-scout-r1",
    ]);

    const byStep = await fetchJson<{ agents: Array<{ id: string }> }>(
      running,
      `/api/agents?q=${encodeURIComponent("record.step:architect")}`,
    );
    expect(byStep.agents.map((turn) => turn.id)).toEqual([
      "00001-i1-architect-r1",
    ]);
  });

  it("lists transcripts live and kept, tails backward in growing chunks and filters per field", async () => {
    const body = await fetchJson<{
      transcripts: Array<{
        id: string;
        live: boolean;
        retained: boolean;
        taskSlug?: string;
        records: Array<{ id: string }>;
      }>;
    }>(running, "/api/transcripts");
    expect(body.transcripts.map((entry) => entry.id)).toEqual(
      expect.arrayContaining([
        "launch-1/fake/sess-alpha",
        "launch-1/fake/sess-orphan",
        "launch-1/fake/sess-live",
      ]),
    );
    const alpha = body.transcripts.find(
      (entry) => entry.id === "launch-1/fake/sess-alpha",
    )!;
    expect(alpha.retained).toBe(true);
    expect(alpha.taskSlug).toBe("alpha");
    expect(alpha.records.map((record) => record.id)).toEqual([
      "00002-i1-alpha-implement-r1",
    ]);
    expect(
      body.transcripts.find((entry) => entry.id === "launch-1/fake/sess-live")
        ?.live,
    ).toBe(true);
    expect(
      body.transcripts.find((entry) => entry.id === "launch-1/fake/sess-orphan")
        ?.live,
    ).toBe(false);

    const filteredList = await fetchJson<{
      transcripts: Array<{ id: string }>;
    }>(running, `/api/transcripts?q=${encodeURIComponent("slug:alpha")}`);
    expect(filteredList.transcripts.map((entry) => entry.id)).toEqual([
      "launch-1/fake/sess-alpha",
    ]);

    const detail = await fetchJson<{
      lines: Array<{ kind: string; text?: string; index: number }>;
      matched: number;
      requestedLines: number;
      bytesRead: number;
      fileBytes: number;
      hasMoreBefore: boolean;
    }>(
      running,
      `/api/transcripts/${encodeURIComponent("launch-1/fake/sess-alpha")}?lines=2`,
    );
    expect(detail.lines.map((line) => line.text)).toEqual([
      "hello alpha",
      "thinking about slug",
    ]);
    expect(detail.requestedLines).toBe(2);
    expect(detail.bytesRead).toBeLessThan(detail.fileBytes);
    expect(detail.bytesRead).toBeGreaterThanOrEqual(64 * 1024);
    expect(detail.hasMoreBefore).toBe(true);

    const queryDetail = await fetchJson<{
      lines: Array<{ text?: string }>;
      matched: number;
    }>(
      running,
      `/api/transcripts/${encodeURIComponent("launch-1/fake/sess-alpha")}?lines=2&q=${encodeURIComponent("text:/^hello alpha$/")}`,
    );
    expect(queryDetail.lines.map((line) => line.text)).toEqual(["hello alpha"]);
    expect(queryDetail.matched).toBe(1);

    await fetchJson(
      running,
      `/api/transcripts/${encodeURIComponent("launch-1/fake/sess-alpha")}?lines=0`,
      400,
    );
    await fetchJson(
      running,
      `/api/transcripts/${encodeURIComponent("launch-1/fake/missing")}`,
      404,
    );
  });
});

describe("dashboard reports", () => {
  it("serves both report series with links to tasks, concerns and turns and filters them", async () => {
    const body = await fetchJson<{
      reports: Array<{
        name: string;
        kind: string;
        at: string;
        path: string;
        trigger?: string;
        tasks: string[];
        concerns: string[];
        records: string[];
        body: string;
      }>;
    }>(running, "/api/reports");
    expect(body.reports.map((report) => report.name)).toEqual([
      "2026-03-04T10-10-00.000Z-agent.md",
      "2026-03-04T10-00-00.000Z.md",
      "2026-03-04T09-40-00.000Z.md",
    ]);

    const [agent, mechanical, trouble] = body.reports;
    expect(mechanical).toMatchObject({
      kind: "mechanical",
      at: "2026-03-04T10:00:00.000Z",
      path: "reports/2026-03-04T10-00-00.000Z.md",
      trigger: "schedule",
      tasks: ["gamma", "omega", "delta", "alpha"],
      concerns: ["00002-i1-alpha-implement-r1#1"],
      records: ["00006-i1-delta-review-r1", "00002-i1-alpha-implement-r1"],
    });
    expect(agent).toMatchObject({
      kind: "agent",
      at: "2026-03-04T10:10:00.000Z",
      path: "reports/2026-03-04T10-10-00.000Z-agent.md",
      tasks: ["alpha", "beta"],
      concerns: ["00001-i1-architect-r1#1"],
      records: ["00004-i1-alpha-review-r2"],
    });
    expect(agent?.trigger).toBeUndefined();
    expect(trouble).toMatchObject({ trigger: "trouble", tasks: [] });

    const agentsOnly = await fetchJson<{ reports: Array<{ name: string }> }>(
      running,
      `/api/reports?q=${encodeURIComponent("kind:agent")}`,
    );
    expect(agentsOnly.reports.map((report) => report.name)).toEqual([
      "2026-03-04T10-10-00.000Z-agent.md",
    ]);

    const troubleOnly = await fetchJson<{ reports: Array<{ name: string }> }>(
      running,
      `/api/reports?q=${encodeURIComponent("trigger:trouble")}`,
    );
    expect(troubleOnly.reports.map((report) => report.name)).toEqual([
      "2026-03-04T09-40-00.000Z.md",
    ]);

    const textQuery = await fetchJson<{ reports: Array<{ name: string }> }>(
      running,
      `/api/reports?q=${encodeURIComponent('"Debt from alpha"')}`,
    );
    expect(textQuery.reports.map((report) => report.name)).toEqual([
      "2026-03-04T10-00-00.000Z.md",
    ]);

    await fetchJson(running, "/api/reports?q=%2Funclosed", 400);
  });

  it("reads a goal without reports tolerantly and ignores non-report entries", () => {
    const root = makeTmp("dashboard-reports-");
    const goalDir = path.join(root, "goal");
    writeTmpFile(
      goalDir,
      "reports/2026-03-04T09-40-00.000Z.md",
      "# Report\n\n- trigger: trouble\n\nTrouble line.\n",
    );
    writeTmpFile(goalDir, "reports/notes.md", "not a report\n");
    fs.mkdirSync(path.join(goalDir, "reports/2026-03-04T09-50-00.000Z.md"), {
      recursive: true,
    });

    expect(
      buildReportsView({
        goalDir: path.join(root, "empty"),
        status: null,
        records: [],
      }),
    ).toEqual({ reports: [] });
    writeTmpFile(root, "broken/reports", "not a folder\n");
    expect(
      buildReportsView({
        goalDir: path.join(root, "broken"),
        status: null,
        records: [],
      }),
    ).toEqual({ reports: [] });
    const view = buildReportsView({
      goalDir,
      status: null,
      records: [],
      query: "trigger:trouble",
    });
    expect(view.reports.map((report) => report.name)).toEqual([
      "2026-03-04T09-40-00.000Z.md",
    ]);
    expect(view.query).toBe("trigger:trouble");
  });
});
