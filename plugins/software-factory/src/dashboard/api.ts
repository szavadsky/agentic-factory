/** Read-only JSON API routes served behind the dashboard token and origin guard. */

import path from "node:path";
import { applySecurityHeaders } from "./access.js";
import {
  buildAgentsView,
  buildConcernsView,
  buildDeliveryListView,
  buildMetricsView,
  buildOverview,
  buildRecordsList,
  buildSteersView,
} from "./goal-views.js";
import { readStatusDocument } from "./status-document.js";
import { jsonResponse } from "./http.js";
import { readTextFile } from "./read.js";
import { readRecords } from "./record-reader.js";
import { QueryError, filterItems } from "./search.js";
import { buildTaskDetail, buildTasksView } from "./tasks-view.js";
import {
  findTranscript,
  listTranscripts,
  readTranscriptDetail,
} from "./transcripts.js";
import type { DashboardApiContext } from "./types.js";

const DEFAULT_TAIL_LINES = 100;
const MAX_TAIL_LINES = 1000;

function queryOf(url: URL): string | undefined {
  const value = url.searchParams.get("q");
  return value === null ? undefined : value;
}

function readStatusResponse(goalDir: string): Response {
  const statusFile = path.join(goalDir, "status.json");
  let raw: string | undefined;
  try {
    raw = readTextFile(statusFile);
  } catch (err) {
    return jsonResponse(
      {
        error: "read_error",
        message: err instanceof Error ? err.message : String(err),
      },
      500,
    );
  }
  if (raw === undefined) {
    return jsonResponse(
      { error: "not_found", message: "status.json has not been written yet" },
      404,
    );
  }
  try {
    return jsonResponse(JSON.parse(raw), 200);
  } catch (err) {
    return jsonResponse(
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

function decodeSegment(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function parseTailLines(url: URL): number | string {
  const raw = url.searchParams.get("lines");
  if (raw === null) return DEFAULT_TAIL_LINES;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_TAIL_LINES) {
    return `lines must be an integer between 1 and ${MAX_TAIL_LINES}`;
  }
  return value;
}

function routeTasks(ctx: DashboardApiContext, url: URL): Response {
  const { status } = readStatusDocument(ctx.goalDir);
  const records = readRecordsFor(ctx);
  const rest = url.pathname.slice("/api/tasks".length);
  if (rest === "") {
    return jsonResponse(
      buildTasksView({
        goal: ctx.goal,
        goalDir: ctx.goalDir,
        status,
        records,
        ...(ctx.taskTypes === undefined ? {} : { taskTypes: ctx.taskTypes }),
        ...(queryOf(url) === undefined ? {} : { query: queryOf(url) }),
      }),
    );
  }
  if (!rest.startsWith("/") || rest.length < 2) {
    return jsonResponse(
      { error: "not_found", message: "Unknown endpoint" },
      404,
    );
  }
  const slug = decodeSegment(rest.slice(1));
  if (slug === undefined) {
    return jsonResponse(
      { error: "bad_request", message: "invalid task slug" },
      400,
    );
  }
  const detail = buildTaskDetail({
    goal: ctx.goal,
    goalDir: ctx.goalDir,
    status,
    records,
    ...(ctx.taskTypes === undefined ? {} : { taskTypes: ctx.taskTypes }),
    slug,
  });
  if (detail.task === null) {
    return jsonResponse({ error: "not_found", message: "task not found" }, 404);
  }
  return jsonResponse(detail);
}

function routeTranscripts(ctx: DashboardApiContext, url: URL): Response {
  const records = readRecordsFor(ctx);
  const transcripts = listTranscripts({
    records,
    ...(ctx.sessionsDir === undefined ? {} : { sessionsDir: ctx.sessionsDir }),
  });
  const rest = url.pathname.slice("/api/transcripts".length);
  if (rest === "") {
    const query = queryOf(url)?.trim() ?? "";
    return jsonResponse({
      transcripts: filterItems(transcripts, query),
      ...(query === "" ? {} : { query }),
    });
  }
  if (!rest.startsWith("/") || rest.length < 2) {
    return jsonResponse(
      { error: "not_found", message: "transcript not found" },
      404,
    );
  }
  const id = decodeSegment(rest.slice(1));
  if (id === undefined) {
    return jsonResponse(
      { error: "bad_request", message: "invalid transcript id" },
      400,
    );
  }
  const transcript = findTranscript(transcripts, id);
  if (transcript === undefined) {
    return jsonResponse(
      { error: "not_found", message: "transcript not found" },
      404,
    );
  }
  const lines = parseTailLines(url);
  if (typeof lines === "string") {
    return jsonResponse({ error: "invalid_lines", message: lines }, 400);
  }
  const detail = readTranscriptDetail(transcript, {
    lines,
    ...(queryOf(url) === undefined ? {} : { query: queryOf(url) }),
  });
  if (detail === null) {
    return jsonResponse(
      { error: "not_found", message: "transcript file is gone" },
      404,
    );
  }
  return jsonResponse(detail);
}

function routeGoals(ctx: DashboardApiContext, url: URL): Response {
  const pathname = url.pathname;
  const query = queryOf(url);
  if (pathname === "/api/overview") {
    return jsonResponse(
      buildOverview({
        goal: ctx.goal,
        goalDir: ctx.goalDir,
        recordsDir: ctx.recordsDir,
        ...(ctx.sessionsDir === undefined
          ? {}
          : { sessionsDir: ctx.sessionsDir }),
        ...(ctx.taskTypes === undefined ? {} : { taskTypes: ctx.taskTypes }),
      }),
    );
  }
  if (pathname === "/api/agents") {
    return jsonResponse(buildAgentsView(readRecordsFor(ctx), query));
  }
  if (pathname === "/api/records") {
    return jsonResponse(buildRecordsList(readRecordsFor(ctx), query));
  }
  if (pathname === "/api/concerns") {
    const { status } = readStatusDocument(ctx.goalDir);
    return jsonResponse(buildConcernsView(status, readRecordsFor(ctx), query));
  }
  if (pathname === "/api/steers") {
    const { status } = readStatusDocument(ctx.goalDir);
    return jsonResponse(buildSteersView(status, readRecordsFor(ctx), query));
  }
  if (pathname === "/api/delivery") {
    const { status } = readStatusDocument(ctx.goalDir);
    return jsonResponse(buildDeliveryListView(status, query));
  }
  if (pathname === "/api/metrics") {
    return jsonResponse(
      buildMetricsView({ goal: ctx.goal, goalDir: ctx.goalDir }),
    );
  }
  return jsonResponse({ error: "not_found", message: "Unknown endpoint" }, 404);
}

/** Handles `/api/*` GET/HEAD routes; returns null only if the request was not an API call. */
export async function routeDashboardApi(
  ctx: DashboardApiContext,
  request: Request,
  url: URL,
): Promise<Response | null> {
  if (!url.pathname.startsWith("/api/")) return null;
  if (ctx.onApiRequest) {
    const handled = await ctx.onApiRequest(request, url);
    if (handled !== null) {
      applySecurityHeaders(handled.headers);
      return handled;
    }
  }
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }
  try {
    if (url.pathname === "/api/health") {
      return jsonResponse({ ok: true, goal: ctx.goal });
    }
    if (url.pathname === "/api/status") return readStatusResponse(ctx.goalDir);
    if (
      url.pathname === "/api/tasks" ||
      url.pathname.startsWith("/api/tasks/")
    ) {
      return routeTasks(ctx, url);
    }
    if (
      url.pathname === "/api/transcripts" ||
      url.pathname.startsWith("/api/transcripts/")
    ) {
      return routeTranscripts(ctx, url);
    }
    return routeGoals(ctx, url);
  } catch (err) {
    if (err instanceof QueryError) {
      return jsonResponse(
        { error: "invalid_query", message: err.message },
        400,
      );
    }
    throw err;
  }
}
