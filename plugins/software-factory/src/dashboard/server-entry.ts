/**
 * Standalone dashboard server entrypoint spawned beside `factory run` (and
 * bundled to `bin/dashboard-server.js` in packed releases). Reads an optional
 * access token from stdin so the secret never appears in process arguments.
 */

import { startDashboardServer } from "./server.js";
import type { DashboardReadyMessage } from "./types.js";

interface ServerCliArgs {
  goal: string;
  goalDir: string;
  recordsDir: string;
  sessionsDir?: string;
  host?: string;
  portMin?: number;
  portMax?: number;
}

function parsePort(flag: string, value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`${flag} must be a TCP port (1-65535), got "${value}"`);
  }
  return n;
}

type StringArgKey = "goal" | "goalDir" | "recordsDir" | "sessionsDir" | "host";
type PortArgKey = "portMin" | "portMax";

const STRING_FLAGS = new Map<string, StringArgKey>([
  ["--goal", "goal"],
  ["--goal-dir", "goalDir"],
  ["--records-dir", "recordsDir"],
  ["--sessions-dir", "sessionsDir"],
  ["--host", "host"],
]);

const PORT_FLAGS = new Map<string, PortArgKey>([
  ["--port-min", "portMin"],
  ["--port-max", "portMax"],
]);

function applyArg(
  values: Partial<ServerCliArgs>,
  flag: string,
  next: string,
): void {
  const stringKey = STRING_FLAGS.get(flag);
  if (stringKey !== undefined) {
    values[stringKey] = next;
    return;
  }
  const portKey = PORT_FLAGS.get(flag);
  if (portKey !== undefined) {
    values[portKey] = parsePort(flag, next);
    return;
  }
  throw new Error(`unknown argument: ${flag}`);
}

function parseArgs(argv: readonly string[]): ServerCliArgs {
  const values: Partial<ServerCliArgs> = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i] ?? "";
    const next = argv[++i];
    if (next === undefined) throw new Error(`${flag} requires a value`);
    applyArg(values, flag, next);
  }
  if (!values.goal || !values.goalDir || !values.recordsDir) {
    throw new Error(
      "dashboard-server requires --goal, --goal-dir and --records-dir",
    );
  }
  return values as ServerCliArgs;
}

async function readStdinToken(): Promise<string | undefined> {
  if (process.stdin.isTTY) return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text.length > 0 ? text.split(/\r?\n/)[0]?.trim() : undefined;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const token = await readStdinToken();
  const handle = await startDashboardServer({
    goal: args.goal,
    goalDir: args.goalDir,
    recordsDir: args.recordsDir,
    ...(args.sessionsDir !== undefined
      ? { sessionsDir: args.sessionsDir }
      : {}),
    config: {
      ...(args.host !== undefined ? { host: args.host } : {}),
      ...(args.portMin !== undefined ? { portMin: args.portMin } : {}),
      ...(args.portMax !== undefined ? { portMax: args.portMax } : {}),
    },
    ...(token !== undefined ? { token } : {}),
  });
  const ready: DashboardReadyMessage = {
    type: "ready",
    host: handle.host,
    port: handle.port,
    url: handle.url,
    redirectPath: handle.redirectPath,
  };
  process.stdout.write(`${JSON.stringify(ready)}\n`);

  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    void handle.stop().finally(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main().catch((err) => {
  process.stderr.write(
    `dashboard-server: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
