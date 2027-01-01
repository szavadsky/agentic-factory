/** Local HTTP server for a single goal's dashboard, reading disk only. */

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
import { routeDashboardApi } from "./api.js";
import { loadDashboardAssets } from "./assets.js";
import { jsonResponse } from "./http.js";
import { dashboardRedirectUrls, writeRedirectPage } from "./redirect.js";
import type {
  DashboardApiContext,
  DashboardAssetStore,
  DashboardServerHandle,
  DashboardServerOptions,
} from "./types.js";

interface RequestContext extends DashboardApiContext {
  token: string;
  assets: DashboardAssetStore;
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
    const apiResponse = await routeDashboardApi(ctx, request, url);
    if (apiResponse !== null) return apiResponse;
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
    recordsDir: opts.recordsDir,
    sessionsDir: opts.sessionsDir,
    ...(opts.taskTypes === undefined ? {} : { taskTypes: opts.taskTypes }),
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
    const urls = dashboardRedirectUrls(
      host,
      port,
      token,
      opts.networkInterfaces,
    );
    url = urls[0]!;
    redirectPath = await writeRedirectPage(opts.goalDir, {
      goal: opts.goal,
      url,
      host,
      port,
      alternateUrls: urls.slice(1),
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
