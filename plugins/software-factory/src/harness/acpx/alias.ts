/**
 * Model names a harness resolves itself, such as its role names. ACP selects
 * only concrete ids, so the name is started once in a throwaway session and
 * the model it lands on serves every turn: records, prices and pools then
 * name what really ran.
 */

import { parseJsonLine } from "../../core/json.js";
import { hostOs } from "../../core/os/index.js";
import { runProcess } from "../../core/proc.js";
import { isJsonObject } from "../../kernel/json-schema.js";
import { scrubSecrets } from "../details.js";
import { expandConfigPaths } from "../local-config.js";
import type { ModelRef } from "../types.js";
import { appendAgentArgs, resolveCommandHead } from "./command.js";
import type { AcpxConfig } from "./config.js";
import { acpxChildEnv } from "./options.js";
import { probeAcpxDefault } from "./probe.js";
import { preparedConfig } from "./run-config.js";
import { acpxTurnSandbox } from "./sandbox.js";
import { setupTimeoutSec } from "./turn/setup.js";
import type { AcpxRuntime } from "./turn/types.js";
import type { AliasResolution } from "./types.js";

type AliasConfig = NonNullable<AcpxConfig["aliases"]>;

/** The alias block when `model` is one of the harness's own names. */
export function aliasConfigFor(
  config: AcpxConfig,
  model: ModelRef,
): AliasConfig | undefined {
  const { aliases } = config;
  return aliases && model.id.startsWith(aliases.prefix) ? aliases : undefined;
}

/** The names one parsed JSON answer holds under a dotted key. */
function namesAt(answer: unknown, at: string | undefined): string[] {
  let value = answer;
  for (const key of at?.split(".") ?? []) {
    value = isJsonObject(value) ? value[key] : undefined;
  }
  if (Array.isArray(value)) {
    return value.filter((name): name is string => typeof name === "string");
  }
  return isJsonObject(value) ? Object.keys(value) : [];
}

async function knownNames(
  runtime: AcpxRuntime,
  { known, prefix }: AliasConfig,
): Promise<string[]> {
  const [head = "", ...args] = known.command;
  const cwd = process.cwd();
  const acpx = await preparedConfig(runtime, runtime.acpx, cwd, {
    probe: true,
  });
  const result = await runProcess({
    cmd: [
      resolveCommandHead(head) ?? head,
      ...args.map((arg) => expandConfigPaths(arg, acpx.configPaths)),
    ],
    cwd,
    env: acpxChildEnv(acpx.env, acpx.envAppend, cwd, { probe: true }),
    sandbox: acpxTurnSandbox(runtime, acpx, cwd),
    timeoutSec: setupTimeoutSec(),
    maxOutputBytes: 1024 * 1024,
  });
  const names =
    result.code === 0 ? namesAt(parseJsonLine(result.stdout), known.at) : [];
  if (names.length === 0) {
    const why = result.timedOut ? "timed out" : `exit ${result.code ?? "none"}`;
    throw new Error(
      `"${known.command.join(" ")}" named no model aliases (${why}): ${scrubSecrets(result.stderr || result.stdout).slice(0, 300)}`,
    );
  }
  return names.map((name) => `${prefix}${name}`).sort();
}

/** The agent command that starts on the alias; the name must stay one argument when it is split. */
function aliasAgent(agent: string, args: string[], model: string): string {
  if (/\s/.test(model)) {
    throw new Error(`model alias "${model}" must not contain whitespace`);
  }
  return appendAgentArgs(
    agent,
    args.map((arg) => arg.replaceAll("{model}", model)),
  );
}

/**
 * Resolves one name. The harness must know it: an unknown name could start the
 * default model without a word.
 */
export async function resolveAcpxAlias(
  runtime: AcpxRuntime,
  aliases: AliasConfig,
  name: string,
): Promise<AliasResolution> {
  const known = await knownNames(runtime, aliases);
  if (!known.includes(name)) return { known };
  const model = await probeAcpxDefault(runtime, {
    ...runtime.acpx,
    agent: aliasAgent(runtime.acpx.agent, aliases.args, name),
  });
  return { model };
}
