import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { startDashboardServer } from "../../src/dashboard/server.js";
import { DASHBOARD_TOKEN_HEADER } from "../../src/dashboard/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { freePortRange } from "./helpers.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function startServer(
  opts: Partial<Parameters<typeof startDashboardServer>[0]> = {},
) {
  const root = makeTmp("dashboard-routing-");
  const goalDir = path.join(root, "artifacts", "goal");
  const recordsDir = path.join(root, "records", "goal");
  fs.mkdirSync(goalDir, { recursive: true });
  fs.mkdirSync(recordsDir, { recursive: true });
  const range = await freePortRange(2);
  const handle = await startDashboardServer({
    goal: "goal",
    goalDir,
    recordsDir,
    ...opts,
    config: { host: "127.0.0.1", ...range, ...opts.config },
  });
  cleanups.push(() => handle.stop());
  return { base: `http://127.0.0.1:${handle.port}`, handle };
}

function jsonHeaders(token: string): Record<string, string> {
  return { [DASHBOARD_TOKEN_HEADER]: token };
}

describe("dashboard routing fallbacks", () => {
  it("keeps method, unknown-path and malformed-segment answers", async () => {
    const { base, handle } = await startServer();
    const auth = jsonHeaders(handle.token);

    const wrongMethod = await fetch(`${base}/api/health`, {
      method: "POST",
      headers: { ...auth, Origin: base },
    });
    expect(wrongMethod.status).toBe(405);
    expect(await wrongMethod.json()).toEqual({ error: "method_not_allowed" });
    expect(wrongMethod.headers.get("referrer-policy")).toBe("no-referrer");

    const notApi = await fetch(`${base}/api`, { headers: auth });
    expect(notApi.status).toBe(404);
    expect(await notApi.json()).toEqual({ error: "not_found" });

    for (const route of ["/api/unknown", "/api/health/", "/api/%68ealth"]) {
      const unknown = await fetch(`${base}${route}`, { headers: auth });
      expect(unknown.status).toBe(404);
      expect(await unknown.json()).toEqual({
        error: "not_found",
        message: "Unknown endpoint",
      });
    }

    const badTask = await fetch(`${base}/api/tasks/%E0%A4%A`, {
      headers: auth,
    });
    expect(badTask.status).toBe(400);
    expect(await badTask.json()).toEqual({
      error: "bad_request",
      message: "invalid task slug",
    });

    const badTranscript = await fetch(`${base}/api/transcripts/%E0%A4%A`, {
      headers: auth,
    });
    expect(badTranscript.status).toBe(400);
    expect(await badTranscript.json()).toEqual({
      error: "bad_request",
      message: "invalid transcript id",
    });
  });

  it("refuses cross-origin writes before reading an unknown route", async () => {
    const { base, handle } = await startServer();
    const denied = await fetch(`${base}/api/unknown`, {
      method: "POST",
      headers: { ...jsonHeaders(handle.token), Origin: "https://evil.example" },
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({
      error: "invalid_origin",
      message: "Cross-origin write request refused.",
    });
  });

  it("answers thrown handler errors as JSON 500 with security headers", async () => {
    const { base, handle } = await startServer({
      async onApiRequest() {
        throw new Error("boom");
      },
    });
    const response = await fetch(`${base}/api/health`, {
      headers: jsonHeaders(handle.token),
    });
    expect(response.status).toBe(500);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await response.json()).toEqual({
      error: "internal_error",
      message: "boom",
    });
  });
});
