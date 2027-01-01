/** Token authentication, first-request URL stripping and write-origin checks. */

import crypto from "node:crypto";
import path from "node:path";
import {
  DASHBOARD_COOKIE_NAME,
  DASHBOARD_REDIRECT_REL_PATH,
  DASHBOARD_TOKEN_BYTES,
  DASHBOARD_TOKEN_HEADER,
  type ExtractedToken,
} from "./types.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Generates a cryptographically random hex access token. */
export function generateDashboardToken(): string {
  return crypto.randomBytes(DASHBOARD_TOKEN_BYTES).toString("hex");
}

/** Constant-time string comparison for access tokens. */
export function tokensMatch(
  expected: string,
  actual: string | undefined,
): boolean {
  if (!actual || expected.length === 0) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Reads a named cookie value from a raw `Cookie` header. */
export function cookieValue(
  header: string | null,
  name: string,
): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}

/** Extracts the access token from query string, session cookie or request header. */
export function extractRequestToken(
  request: Request,
  url: URL,
): ExtractedToken {
  const queryToken = url.searchParams.get("token");
  if (queryToken !== null && queryToken.length > 0) {
    return { token: queryToken, fromQuery: true };
  }
  const cookieToken = cookieValue(
    request.headers.get("cookie"),
    DASHBOARD_COOKIE_NAME,
  );
  if (cookieToken !== undefined && cookieToken.length > 0) {
    return { token: cookieToken, fromQuery: false };
  }
  const headerToken = request.headers.get(DASHBOARD_TOKEN_HEADER);
  if (headerToken !== null && headerToken.length > 0) {
    return { token: headerToken, fromQuery: false };
  }
  return { token: undefined, fromQuery: false };
}

/** True for state-changing HTTP methods whose origin must match the server. */
export function isWriteMethod(method: string): boolean {
  return !SAFE_METHODS.has(method.toUpperCase());
}

function originOf(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    return parsed.origin === "null" ? undefined : parsed.origin;
  } catch {
    return undefined;
  }
}

/**
 * Verifies a write request originates from the same origin as the dashboard
 * URL. Requires an explicit matching `Origin` header, or a matching `Referer`
 * origin when `Origin` is absent; rejects missing, `null` or cross-origin headers.
 */
export function isAllowedOrigin(
  request: Request,
  expectedOrigin: string,
): boolean {
  const originHeader = request.headers.get("origin");
  if (originHeader !== null) {
    if (originHeader === "null") return false;
    return originOf(originHeader) === expectedOrigin;
  }
  const refererHeader = request.headers.get("referer");
  if (refererHeader !== null) {
    return originOf(refererHeader) === expectedOrigin;
  }
  return false;
}

/** Builds the `Set-Cookie` header storing the verified token for subsequent requests. */
export function buildSessionCookie(token: string, secure: boolean): string {
  const parts = [
    `${DASHBOARD_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/** Returns a relative URL path with the `token` query parameter removed. */
export function stripTokenUrl(url: URL): string {
  const params = new URLSearchParams(url.search);
  params.delete("token");
  const query = params.toString();
  return `${url.pathname}${query ? `?${query}` : ""}${url.hash}`;
}

/** Escapes HTML special characters for inline text and attribute interpolation. */
export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Standard security headers attached to every dashboard server response. */
export function applySecurityHeaders(headers: Headers): void {
  if (!headers.has("Cache-Control")) headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
}

/** Refusal sent for any request missing or carrying a wrong access token. */
export function refusalResponse(
  request: Request,
  goalDir: string,
  servingGoal?: string,
  redirectRelPath = DASHBOARD_REDIRECT_REL_PATH,
): Response {
  const localPage = path.join(goalDir, redirectRelPath);
  const advice = servingGoal
    ? `Access denied. This dashboard is serving goal "${servingGoal}". A page from another goal is stale. Open the local redirect page in the goal folder: ${localPage}`
    : `Access denied. Open the local redirect page in the goal folder: ${localPage}`;
  const headers = new Headers();
  const accept = request.headers.get("accept") ?? "";
  if (accept.includes("text/html")) {
    headers.set("Content-Type", "text/html; charset=utf-8");
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="referrer" content="no-referrer">
  <title>Factory Dashboard — Access Required</title>
</head>
<body>
  <main>
    <h1>Dashboard access required</h1>
    <p>${escapeHtml(advice)}</p>
  </main>
</body>
</html>
`;
    return new Response(html, { status: 403, headers });
  }
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(
    JSON.stringify({ error: "access_denied", message: advice, localPage }),
    { status: 403, headers },
  );
}

/** Refusal sent when a state-changing request fails the same-origin check. */
export function originRefusalResponse(): Response {
  const headers = new Headers();
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(
    JSON.stringify({
      error: "invalid_origin",
      message: "Cross-origin write request refused.",
    }),
    { status: 403, headers },
  );
}
