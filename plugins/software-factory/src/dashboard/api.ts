/** Read-only JSON API routes served behind the dashboard token and origin guard. */

import path from "node:path";
import type { Context, Hono } from "hono";
import {
  buildAgentsView,
  buildConcernsView,
  buildDeliveryListView,
  buildMetricsView,
  buildOverview,
  buildRecordsList,
  buildSteersView,
} from "./goal-views.js";
import { readTextFile } from "./read.js";
import { readRecords } from "./record-reader.js";
import { buildReportsView } from "./reports-view.js";
import { filterItems, QueryError } from "./search.js";
import { readStatusDocument } from "./status-document.js";
import { buildTaskDetail, buildTasksView } from "./tasks-view.js";
import {
  findTranscript,
  listTranscripts,
  readTranscriptDetail,
} from "./transcripts.js";
import type { DashboardApiContext } from "./types.js";

const DEFAULT_TAIL_LINES = 100;
const MAX_TAIL_LINES = 1000;

function readStatusResponse(c: Context, goalDir: string): Response {
  const statusFile = path.join(goalDir, "status.json");
  let raw: string | undefined;
  try {
    raw = readTextFile(statusFile);
  } catch (err) {
    return c.json(
      {
        error: "read_error",
        message: err instanceof Error ? err.message : String(err),
      },
      500,
    );
  }
  if (raw === undefined) {
    return c.json(
      { error: "not_found", message: "status.json has not been written yet" },
      404,
    );
  }
  try {
    return c.json(JSON.parse(raw), 200);
  } catch (err) {
    return c.json(
      {
        error: "invalid_status",
        message: `status.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      },
      502,
    );
  }
}

function readRecordsFor(ctx: DashboardApiContext) {
  return readRecords({
    recordsDir: ctx.recordsDir,
    ...(ctx.sessionsDir === undefined ? {} : { sessionsDir: ctx.sessionsDir }),
  });
}

function listTranscriptsFor(ctx: DashboardApiContext) {
  return listTranscripts({
    records: readRecordsFor(ctx),
    ...(ctx.sessionsDir === undefined ? {} : { sessionsDir: ctx.sessionsDir }),
  });
}

function decodeSegment(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function parseTailLines(raw: string | undefined): number | string {
  if (raw === undefined) return DEFAULT_TAIL_LINES;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_TAIL_LINES) {
    return `lines must be an integer between 1 and ${MAX_TAIL_LINES}`;
  }
  return value;
}

function routeTasksList(c: Context, ctx: DashboardApiContext): Response {
  const { status } = readStatusDocument(ctx.goalDir);
  const query = c.req.query("q");
  return c.json(
    buildTasksView({
      goal: ctx.goal,
      goalDir: ctx.goalDir,
      status,
      records: readRecordsFor(ctx),
      ...(ctx.taskTypes === undefined ? {} : { taskTypes: ctx.taskTypes }),
      ...(query === undefined ? {} : { query }),
    }),
  );
}

function routeTaskDetail(c: Context, ctx: DashboardApiContext): Response {
  const { status } = readStatusDocument(ctx.goalDir);
  const rest = c.req.path.slice("/api/tasks".length);
  if (!rest.startsWith("/") || rest.length < 2) {
    return c.json({ error: "not_found", message: "Unknown endpoint" }, 404);
  }
  const slug = decodeSegment(rest.slice(1));
  if (slug === undefined) {
    return c.json({ error: "bad_request", message: "invalid task slug" }, 400);
  }
  const detail = buildTaskDetail({
    goal: ctx.goal,
    goalDir: ctx.goalDir,
    status,
    records: readRecordsFor(ctx),
    ...(ctx.taskTypes === undefined ? {} : { taskTypes: ctx.taskTypes }),
    slug,
  });
  if (detail.task === null) {
    return c.json({ error: "not_found", message: "task not found" }, 404);
  }
  return c.json(detail);
}

function routeTranscriptsList(c: Context, ctx: DashboardApiContext): Response {
  const query = c.req.query("q")?.trim() ?? "";
  return c.json({
    transcripts: filterItems(listTranscriptsFor(ctx), query),
    ...(query === "" ? {} : { query }),
  });
}

function routeTranscriptDetail(c: Context, ctx: DashboardApiContext): Response {
  const transcripts = listTranscriptsFor(ctx);
  const rest = c.req.path.slice("/api/transcripts".length);
  if (!rest.startsWith("/") || rest.length < 2) {
    return c.json({ error: "not_found", message: "transcript not found" }, 404);
  }
  const id = decodeSegment(rest.slice(1));
  if (id === undefined) {
    return c.json(
      { error: "bad_request", message: "invalid transcript id" },
      400,
    );
  }
  const transcript = findTranscript(transcripts, id);
  if (transcript === undefined) {
    return c.json({ error: "not_found", message: "transcript not found" }, 404);
  }
  const lines = parseTailLines(c.req.query("lines"));
  if (typeof lines === "string") {
    return c.json({ error: "invalid_lines", message: lines }, 400);
  }
  const query = c.req.query("q");
  const detail = readTranscriptDetail(transcript, {
    lines,
    ...(query === undefined ? {} : { query }),
  });
  if (detail === null) {
    return c.json(
      { error: "not_found", message: "transcript file is gone" },
      404,
    );
  }
  return c.json(detail);
}

function registerViewRoutes(app: Hono, ctx: DashboardApiContext): void {
  app.get("/api/overview", (c) =>
    c.json(
      buildOverview({
        goal: ctx.goal,
        goalDir: ctx.goalDir,
        recordsDir: ctx.recordsDir,
        ...(ctx.sessionsDir === undefined
          ? {}
          : { sessionsDir: ctx.sessionsDir }),
        ...(ctx.taskTypes === undefined ? {} : { taskTypes: ctx.taskTypes }),
      }),
    ),
  );
  app.get("/api/agents", (c) =>
    c.json(buildAgentsView(readRecordsFor(ctx), c.req.query("q"))),
  );
  app.get("/api/records", (c) =>
    c.json(buildRecordsList(readRecordsFor(ctx), c.req.query("q"))),
  );
  app.get("/api/concerns", (c) => {
    const { status } = readStatusDocument(ctx.goalDir);
    return c.json(
      buildConcernsView(status, readRecordsFor(ctx), c.req.query("q")),
    );
  });
  app.get("/api/steers", (c) => {
    const { status } = readStatusDocument(ctx.goalDir);
    return c.json(
      buildSteersView(status, readRecordsFor(ctx), c.req.query("q")),
    );
  });
  app.get("/api/delivery", (c) => {
    const { status } = readStatusDocument(ctx.goalDir);
    return c.json(buildDeliveryListView(status, c.req.query("q")));
  });
  app.get("/api/metrics", (c) =>
    c.json(buildMetricsView({ goal: ctx.goal, goalDir: ctx.goalDir })),
  );
  app.get("/api/reports", (c) => {
    const { status } = readStatusDocument(ctx.goalDir);
    return c.json(
      buildReportsView({
        goalDir: ctx.goalDir,
        status,
        records: readRecordsFor(ctx),
        ...(c.req.query("q") === undefined ? {} : { query: c.req.query("q") }),
      }),
    );
  });
}

/** Registers `/api/*` GET/HEAD routes and the API error mapper on `app`. */
export function registerDashboardApi(
  app: Hono,
  ctx: DashboardApiContext,
): void {
  app.get("/api/health", (c) => c.json({ ok: true, goal: ctx.goal }));
  app.get("/api/status", (c) => readStatusResponse(c, ctx.goalDir));
  app.get("/api/tasks", (c) => routeTasksList(c, ctx));
  app.get("/api/tasks/*", (c) => routeTaskDetail(c, ctx));
  app.get("/api/transcripts", (c) => routeTranscriptsList(c, ctx));
  app.get("/api/transcripts/*", (c) => routeTranscriptDetail(c, ctx));
  registerViewRoutes(app, ctx);
  app.onError((err, c) => {
    if (err instanceof QueryError) {
      return c.json({ error: "invalid_query", message: err.message }, 400);
    }
    return c.json(
      {
        error: "internal_error",
        message: err instanceof Error ? err.message : String(err),
      },
      500,
    );
  });
}
