/** Local HTTP server for a single goal's dashboard, reading disk only. */

import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_DASHBOARD_HOST,
  DEFAULT_DASHBOARD_PORT_MAX,
  DEFAULT_DASHBOARD_PORT_MIN,
} from "../kernel/config/dashboard-schema.js";
import {
  applySecurityHeaders,
  buildSessionCookie,
  extractRequestToken,
  generateDashboardToken,
  isAllowedOrigin,
  isWriteMethod,
  originRefusalResponse,
  refusalResponse,
  stripTokenUrl,
  tokensMatch,
} from "./access.js";
import { loadDashboardAssets } from "./assets.js";
import { dashboardRedirectUrl, writeRedirectPage } from "./redirect.js";
import type {
  DashboardAssetStore,
  DashboardServerHandle,
  DashboardServerOptions,
} from "./types.js";

function jsonResponse(body: unknown, status = 200): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
  });
  applySecurityHeaders(headers);
  return new Response(JSON.stringify(body), { status, headers });
}

function readStatusResponse(goalDir: string): Response {
  const statusFile = path.join(goalDir, "status.json");
  let raw: string;
  try {
    raw = fs.readFileSync(statusFile, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return jsonResponse(
        { error: "not_found", message: "status.json has not been written yet" },
        404,
      );
    }
    return jsonResponse(
      {
        error: "read_error",
        message: err instanceof Error ? err.message : String(err),
      },
      500,
    );
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return jsonResponse(parsed, 200);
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

function isAddrInUse(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "EADDRINUSE") return true;
  return /EADDRINUSE|address already in use|port .* in use/i.test(err.message);
}

function bindInRange(
  host: string,
  portMin: number,
  portMax: number,
  fetch: (request: Request) => Response | Promise<Response>,
): ReturnType<typeof Bun.serve> {
  let lastError: unknown;
  for (let port = portMin; port <= portMax; port++) {
    try {
      return Bun.serve({
        hostname: host,
        port,
        fetch,
        error(err) {
          return jsonResponse(
            {
              error: "internal_error",
              message: err instanceof Error ? err.message : String(err),
            },
            500,
          );
        },
      });
    } catch (err) {
      if (isAddrInUse(err)) {
        lastError = err;
        continue;
      }
      throw err;
    }
  }
  const detail = lastError instanceof Error ? ` (${lastError.message})` : "";
  throw new Error(
    `no available dashboard port on ${host} in range ${portMin}-${portMax}${detail}`,
  );
}

function tokenRedirectResponse(url: URL, token: string): Response {
  const headers = new Headers({
    Location: stripTokenUrl(url),
    "Set-Cookie": buildSessionCookie(token, url.protocol === "https:"),
  });
  applySecurityHeaders(headers);
  return new Response(null, { status: 302, headers });
}

interface RequestContext {
  goal: string;
  goalDir: string;
  token: string;
  assets: DashboardAssetStore;
  onApiRequest?: DashboardServerOptions["onApiRequest"];
}

async function routeApiRequest(
  ctx: RequestContext,
  request: Request,
  url: URL,
): Promise<Response> {
  if (ctx.onApiRequest) {
    const handled = await ctx.onApiRequest(request, url);
    if (handled !== null) {
      applySecurityHeaders(handled.headers);
      return handled;
    }
  }
  if (request.method === "GET" || request.method === "HEAD") {
    if (url.pathname === "/api/health") {
      return jsonResponse({ ok: true, goal: ctx.goal });
    }
    if (url.pathname === "/api/status") {
      return readStatusResponse(ctx.goalDir);
    }
  }
  return jsonResponse({ error: "not_found", message: "Unknown endpoint" }, 404);
}

async function handleDashboardRequest(
  ctx: RequestContext,
  request: Request,
): Promise<Response> {
  const url = new URL(request.url);
  const extracted = extractRequestToken(request, url);
  if (!tokensMatch(ctx.token, extracted.token)) {
    return refusalResponse(request, ctx.goalDir);
  }
  const method = request.method.toUpperCase();
  if (extracted.fromQuery && (method === "GET" || method === "HEAD")) {
    return tokenRedirectResponse(url, ctx.token);
  }
  if (isWriteMethod(method) && !isAllowedOrigin(request, url.origin)) {
    return originRefusalResponse();
  }
  if (url.pathname.startsWith("/api/")) {
    return routeApiRequest(ctx, request, url);
  }
  if (method !== "GET" && method !== "HEAD") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }
  const asset = ctx.assets.serve(url.pathname);
  if (asset !== null) return asset;
  return jsonResponse({ error: "not_found" }, 404);
}

/**
 * Starts the dashboard HTTP server on the first free port in the configured
 * range, writes the local redirect HTML page into `goalDir`, and returns its
 * handle.
 */
export async function startDashboardServer(
  opts: DashboardServerOptions,
): Promise<DashboardServerHandle> {
  const host = opts.config?.host ?? DEFAULT_DASHBOARD_HOST;
  const portMin = opts.config?.portMin ?? DEFAULT_DASHBOARD_PORT_MIN;
  const portMax = opts.config?.portMax ?? DEFAULT_DASHBOARD_PORT_MAX;
  if (portMin > portMax) {
    throw new Error(
      `invalid dashboard port range: ${portMin}-${portMax} (portMin must be <= portMax)`,
    );
  }
  const token = opts.token ?? generateDashboardToken();
  const assets = await loadDashboardAssets({
    publicDir: opts.publicDir,
    webEntry: opts.webEntry,
  });
  const ctx: RequestContext = {
    goal: opts.goal,
    goalDir: opts.goalDir,
    token,
    assets,
    onApiRequest: opts.onApiRequest,
  };
  const server = bindInRange(host, portMin, portMax, (request) =>
    handleDashboardRequest(ctx, request),
  );
  let port: number;
  let url: string;
  let redirectPath: string;
  try {
    port = server.port ?? portMin;
    url = dashboardRedirectUrl(host, port, token);
    redirectPath = await writeRedirectPage(opts.goalDir, {
      goal: opts.goal,
      url,
      host,
      port,
    });
  } catch (err) {
    await server.stop(true);
    throw err;
  }
  let stopped = false;
  return {
    host,
    port,
    url,
    redirectPath,
    token,
    async stop() {
      if (stopped) return;
      stopped = true;
      await server.stop(true);
    },
  };
}
