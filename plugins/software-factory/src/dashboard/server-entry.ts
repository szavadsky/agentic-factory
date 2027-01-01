/**
 * Standalone dashboard server entrypoint spawned beside `factory run` (and
 * bundled to `bin/dashboard-server.js` in packed releases). Reads an optional
 * access token from stdin so the secret never appears in process arguments.
 */

import type { TaskTypeDefinition } from "../kernel/types.js";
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
  taskTypesJson?: string;
}

function parsePort(flag: string, value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`${flag} must be a TCP port (1-65535), got "${value}"`);
  }
  return n;
}

type StringArgKey =
  "goal" | "goalDir" | "recordsDir" | "sessionsDir" | "host" | "taskTypesJson";
type PortArgKey = "portMin" | "portMax";

const STRING_FLAGS = new Map<string, StringArgKey>([
  ["--goal", "goal"],
  ["--goal-dir", "goalDir"],
  ["--records-dir", "recordsDir"],
  ["--sessions-dir", "sessionsDir"],
  ["--host", "host"],
  ["--task-types", "taskTypesJson"],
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
  return new Promise<string | undefined>((resolve) => {
    let buffered = "";
    const finish = (value: string | undefined): void => {
      process.stdin.removeListener("data", onData);
      process.stdin.removeListener("end", onEnd);
      resolve(value);
    };
    const onData = (chunk: Buffer | string): void => {
      buffered += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
      const newlineIndex = buffered.indexOf("\n");
      if (newlineIndex === -1) return;
      const firstLine = buffered.slice(0, newlineIndex).trim();
      finish(firstLine.length > 0 ? firstLine : undefined);
    };
    const onEnd = (): void => {
      const firstLine = buffered.trim().split(/\r?\n/)[0]?.trim();
      finish(firstLine ? firstLine : undefined);
    };
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
  });
}

function parseTaskTypes(text: string): Record<string, TaskTypeDefinition> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("--task-types must be valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("--task-types must be a JSON object");
  }
  const result: Record<string, TaskTypeDefinition> = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      typeof (value as { flow?: unknown }).flow !== "string" ||
      typeof (value as { kind?: unknown }).kind !== "string"
    ) {
      throw new Error(
        `--task-types entry "${name}" must be an object with string "flow" and "kind"`,
      );
    }
    result[name] = value as TaskTypeDefinition;
  }
  return result;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  let handle: Awaited<ReturnType<typeof startDashboardServer>> | undefined;
  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    if (handle === undefined) {
      process.exit(0);
      return;
    }
    void handle.stop().finally(() => {
      process.exit(0);
    });
  };
  if (!process.stdin.isTTY) {
    // stdin is a lifeline held open by the launcher; its EOF (parent death, even SIGKILL) shuts the server down instead of orphaning it.
    process.stdin.once("end", shutdown);
    process.stdin.on("data", () => {});
  }
  const token = await readStdinToken();
  handle = await startDashboardServer({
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
    ...(args.taskTypesJson === undefined
      ? {}
      : { taskTypes: parseTaskTypes(args.taskTypesJson) }),
  });
  const ready: DashboardReadyMessage = {
    type: "ready",
    host: handle.host,
    port: handle.port,
    url: handle.url,
    redirectPath: handle.redirectPath,
  };
  process.stdout.write(`${JSON.stringify(ready)}\n`);

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main().catch((err) => {
  process.stderr.write(
    `dashboard-server: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
