/** JSON response helper shared by the dashboard server and API routes. */

import { applySecurityHeaders } from "./access.js";

export function jsonResponse(body: unknown, status = 200): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
  });
  applySecurityHeaders(headers);
  return new Response(JSON.stringify(body), { status, headers });
}
