/** `factory dashboard <goal>`: serves one goal's dashboard until interrupted. */

import fs from "node:fs";
import path from "node:path";
import { logger } from "../../core/logger.js";
import { redirectHostForBind } from "../../dashboard/redirect.js";
import { startDashboardServer } from "../../dashboard/server.js";
import {
  loadConfigs,
  resolveGoalPaths,
  resolveLaunchTarget,
} from "../../kernel/config.js";
import type { ParsedArgs } from "../dispatch/types.js";

function resolveGoalName(parsed: ParsedArgs): string {
  if (parsed.goal && parsed.file && parsed.goal !== parsed.file) {
    throw new Error(
      `dashboard received conflicting goals: positional "${parsed.file}" and --goal "${parsed.goal}"`,
    );
  }
  const goal = parsed.goal ?? parsed.file;
  if (!goal) {
    throw new Error(
      "dashboard requires a goal name (factory dashboard <goal> or --goal <name>)",
    );
  }
  return goal;
}

/** Runs the dashboard server in the foreground until SIGINT or SIGTERM. */
export async function dashboardCommand(parsed: ParsedArgs): Promise<number> {
  const goal = resolveGoalName(parsed);
  const target = resolveLaunchTarget(parsed.repo);
  const configs = loadConfigs(target, { runConfigPath: parsed.runConfig });
  const paths = resolveGoalPaths(configs, target, goal);
  if (!fs.existsSync(paths.goalDir)) {
    throw new Error(`goal "${goal}" has no directory at ${paths.goalDir}`);
  }
  const handle = await startDashboardServer({
    goal,
    goalDir: paths.goalDir,
    recordsDir: paths.recordsDir,
    sessionsDir: path.join(paths.sessionsDir, goal),
    config: configs.run.dashboard,
    taskTypes: configs.process.taskTypes,
  });
  logger.info(`dashboard: ${handle.redirectPath}`);
  logger.info(
    `listening: http://${redirectHostForBind(handle.host)}:${handle.port}/ (open the local redirect page to sign in)`,
  );
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      void handle.stop().finally(resolve);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
}
