/**
 * The acpx agent route a turn or probe runs through. Linux, macOS and
 * non-raw entries keep the plain selection; a Windows raw entry runs from a
 * factory-owned acpx home because acpx refuses raw `--agent` strings there.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeTextAtomic } from "../../core/atomic-write.js";
import { isENOENT } from "../../core/fs.js";
import { hostOs } from "../../core/os/index.js";
import { scriptPath } from "../../core/package-root.js";
import { errorMessage } from "../../core/text.js";
import { resolveRawAgentCommand, resolveRawAgentArgv } from "./command.js";
import type { AcpxRunConfig } from "./config.js";
import { expandAcpxEnv } from "./options.js";
import type { AcpxAgentRoute, PreparedRawAcpxHome } from "./types.js";

export type { AcpxAgentRoute, PreparedRawAcpxHome } from "./types.js";

/** The standalone launcher a factory-owned raw agent entry runs through. */
export function rawLauncherPath(): string {
  return scriptPath("src/harness/acpx/raw-launcher.ts", "bin/raw-launcher.js");
}

const RAW_LAUNCHER = rawLauncherPath();
const AGENT_NAME_PREFIX = "factory-raw-";
const KEY_HEX_LENGTH = 16;
const ACPX_HOMES_DIR = "acpx-homes";

/** The factory state root under a user home. */
export function acpxStateRoot(userHome: string): string {
  return path.join(userHome, ".local", "share", "factory");
}

/**
 * The root holding all factory-owned acpx homes, always under the OS user's
 * home; `homeDir` lets tests inject another root.
 */
export function acpxHomesDir(userHome: string = os.homedir()): string {
  return path.join(acpxStateRoot(userHome), ACPX_HOMES_DIR);
}

/** A stable key naming one factory-owned acpx home for this argv and real home. */
export function rawAgentHomeKey(
  argv: readonly string[],
  realHome: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify(argv) + realHome)
    .digest("hex")
    .slice(0, KEY_HEX_LENGTH);
}

async function readUserAcpxConfig(
  file: string,
): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(file, "utf8");
  } catch (err) {
    if (isENOENT(err)) return {};
    throw new Error(`Cannot read acpx config ${file}: ${errorMessage(err)}`, {
      cause: err,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid JSON in acpx config ${file}: ${errorMessage(err)}`,
      {
        cause: err,
      },
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid acpx config ${file}: expected a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function userAgents(
  config: Record<string, unknown>,
  userConfigFile: string,
): Record<string, unknown> {
  const agents = config.agents;
  if (agents === undefined) return {};
  if (agents === null || typeof agents !== "object" || Array.isArray(agents)) {
    throw new Error(
      `Invalid acpx config ${userConfigFile}: "agents" must be an object`,
    );
  }
  return agents as Record<string, unknown>;
}

async function readExisting(file: string): Promise<string | undefined> {
  try {
    return await fs.promises.readFile(file, "utf8");
  } catch (err) {
    if (isENOENT(err)) return undefined;
    throw new Error(`Cannot read acpx config ${file}: ${errorMessage(err)}`, {
      cause: err,
    });
  }
}

/** Prepares one factory-owned acpx home under `homesDir` for a raw agent argv. */
async function prepareHomeIn(
  argv: readonly string[],
  realHome: string,
  homesDir: string,
): Promise<PreparedRawAcpxHome> {
  const key = rawAgentHomeKey(argv, realHome);
  const home = path.join(homesDir, key);
  const userConfigFile = path.join(realHome, ".acpx", "config.json");
  const userConfig = await readUserAcpxConfig(userConfigFile);
  const agents = userAgents(userConfig, userConfigFile);
  const name = `${AGENT_NAME_PREFIX}${key}`;
  const config = {
    ...userConfig,
    agents: {
      ...agents,
      [name]: {
        argv: [
          process.execPath,
          "--no-env-file",
          RAW_LAUNCHER,
          realHome,
          ...argv,
        ],
      },
    },
  };
  const content = `${JSON.stringify(config, null, 2)}\n`;
  const configPath = path.join(home, ".acpx", "config.json");
  const existing = await readExisting(configPath);
  if (existing !== content) {
    await writeTextAtomic(configPath, content);
  } else {
    const now = new Date();
    try {
      await fs.promises.utimes(configPath, now, now);
    } catch (err) {
      if (!isENOENT(err)) {
        throw new Error(
          `Cannot refresh acpx config ${configPath}: ${errorMessage(err)}`,
          { cause: err },
        );
      }
      await writeTextAtomic(configPath, content);
    }
  }
  return { home, name, configPath };
}

/**
 * Prepares the factory-owned acpx home for one raw agent argv. Explicit
 * inputs let tests exercise the file preparation on every host OS.
 */
export async function prepareRawAgentHome(
  argv: readonly string[],
  realHome: string,
  stateRoot: string,
): Promise<PreparedRawAcpxHome> {
  return prepareHomeIn(argv, realHome, path.join(stateRoot, ACPX_HOMES_DIR));
}

function configuredUserProfile(
  config: AcpxRunConfig,
  cwd: string,
  probe: boolean,
): string | undefined {
  for (const [key, value] of Object.entries(config.env ?? {})) {
    if (key.toLowerCase() !== "userprofile" || value.length === 0) continue;
    const expanded = expandAcpxEnv({ [key]: value }, cwd, { probe });
    const profile = expanded?.[key];
    return profile !== undefined && profile.length > 0 ? profile : undefined;
  }
  return undefined;
}

/** The route one acpx turn or probe runs every process through. */
export async function resolveAcpxAgentRoute(
  config: AcpxRunConfig,
  options: {
    /** Turn or probe working directory for `{cwd}` expansion; defaults to the process cwd. */
    cwd?: string;
    /** A probe drops `{cwd}` env entries, so a `{cwd}` USERPROFILE falls back to the OS home. */
    probe?: boolean;
    /** OS user home override for tests; factory homes always live under it. */
    homeDir?: string;
  } = {},
): Promise<AcpxAgentRoute> {
  if (!config.raw) {
    return { selection: [config.agent], env: {}, positionalAgent: true };
  }
  const argv = resolveRawAgentArgv(config.agent);
  if (hostOs().platform !== "windows") {
    return {
      selection: ["--agent", resolveRawAgentCommand(config.agent)],
      env: {},
      positionalAgent: false,
    };
  }
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const realHome =
    configuredUserProfile(config, cwd, options.probe === true) ?? os.homedir();
  const prepared = await prepareHomeIn(
    argv,
    realHome,
    acpxHomesDir(options.homeDir),
  );
  return {
    selection: [prepared.name],
    env: { USERPROFILE: prepared.home },
    home: prepared.home,
    positionalAgent: true,
  };
}
