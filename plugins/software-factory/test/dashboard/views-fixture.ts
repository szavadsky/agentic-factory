import net from "node:net";
import { startDashboardServer } from "../../src/dashboard/server.js";
import { DASHBOARD_TOKEN_HEADER } from "../../src/dashboard/types.js";

export type { DashboardFixture } from "./views-fixture-files.js";
export { makeDashboardFixture } from "./views-fixture-data.js";
import type { DashboardFixture } from "./views-fixture-files.js";
import { FIXTURE_TASK_TYPES } from "./views-fixture-files.js";

export interface RunningFixture {
  base: string;
  token: string;
  handle: Awaited<ReturnType<typeof startDashboardServer>>;
}

async function freePortRange(
  count: number,
  host = "127.0.0.1",
): Promise<{ portMin: number; portMax: number }> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve());
  });
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return { portMin: port, portMax: port + Math.max(count, 12) };
}

export async function startFixtureDashboard(
  fixture: DashboardFixture,
): Promise<RunningFixture> {
  const range = await freePortRange(4);
  const handle = await startDashboardServer({
    goal: "fixture-goal",
    goalDir: fixture.goalDir,
    recordsDir: fixture.recordsDir,
    sessionsDir: fixture.sessionsDir,
    config: { host: "127.0.0.1", ...range },
    taskTypes: FIXTURE_TASK_TYPES,
  });
  return {
    handle,
    token: handle.token,
    base: `http://127.0.0.1:${handle.port}`,
  };
}

export async function fetchJson<T>(
  running: RunningFixture,
  route: string,
  expectedStatus = 200,
): Promise<T> {
  const response = await fetch(`${running.base}${route}`, {
    headers: { [DASHBOARD_TOKEN_HEADER]: running.token },
  });
  const body = (await response.json()) as T;
  if (response.status !== expectedStatus) {
    throw new Error(
      `expected HTTP ${expectedStatus} for ${route}, got ${response.status}: ${JSON.stringify(body)}`,
    );
  }
  return body;
}
