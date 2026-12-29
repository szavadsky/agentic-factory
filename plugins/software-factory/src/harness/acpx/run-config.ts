/** The binding one acpx process runs with: the entry, the turn's own block, and the harness's config files. */

import { expandConfigPaths } from "../local-config.js";
import type { TurnRequest } from "../types.js";
import type { AcpxRunConfig, AcpxTurnOpaque } from "./config.js";
import type { AcpxRuntime } from "./turn/types.js";

/** The entry's binding under the turn's own block, which never drops the entry's process options. */
export function turnConfig(
  runtime: AcpxRuntime,
  req: TurnRequest,
): AcpxRunConfig {
  const opaque = req.opaque as AcpxTurnOpaque | undefined;
  const config = { ...runtime.acpx, ...opaque };
  if (req.env !== undefined) config.env = { ...(config.env ?? {}), ...req.env };
  if (typeof config.agent !== "string" || !config.agent) {
    throw new Error(`acpx harness "${runtime.id}" has no agent configured`);
  }
  return config;
}

function mapValues<T, R>(
  record: Record<string, T> | undefined,
  map: (value: T) => R,
): Record<string, R> | undefined {
  if (record === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, map(value)]),
  );
}

/**
 * Writes the harness's config files a run in `cwd` needs and names them in the
 * process options. The agent command keeps its tokens until it is split, so a
 * path with spaces stays one argument.
 */
export async function preparedConfig(
  runtime: AcpxRuntime,
  config: AcpxRunConfig,
  cwd: string,
  options: { probe?: boolean } = {},
): Promise<AcpxRunConfig> {
  if (!runtime.localConfig) return config;
  const configPaths = await runtime.localConfig.write(cwd, options);
  const expand = (text: string): string => expandConfigPaths(text, configPaths);
  return {
    ...config,
    configPaths,
    args: config.args?.map(expand),
    env: mapValues(config.env, expand),
    envAppend: mapValues(config.envAppend, (values) => values.map(expand)),
  };
}
