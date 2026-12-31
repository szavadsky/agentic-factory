/**
 * Harness profiles: reusable harness entries a run config builds on. The
 * package ships one YAML file per known harness and a repository overlays or
 * adds files of its own, so a harness is integrated by a resource file alone.
 */

import fs from "node:fs";
import path from "node:path";
import { isJsonObject } from "../../core/json.js";
import type { Finding } from "../findings.js";
import { deepMerge, readLayer } from "./load.js";
import type { HarnessProfile } from "./types.js";
import { logger } from "../../core/logger.js";

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Every profile file under `dirs`, lowest layer first and sorted within one. */
export function harnessProfileFiles(dirs: readonly string[]): string[] {
  return dirs.flatMap((dir) => {
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".yaml"))
      .sort()
      .map((name) => path.join(dir, name));
  });
}

/** The harness ids the aliases and their literal fallbacks run on. */
function aliasHarnesses(aliases: unknown): string[] {
  if (!isJsonObject(aliases)) return [];
  return Object.values(aliases).flatMap((alias) => {
    if (!isJsonObject(alias)) return [];
    const legs = Array.isArray(alias.fallbacks) ? alias.fallbacks : [];
    return [alias, ...legs].flatMap((leg) =>
      isJsonObject(leg) && typeof leg.harness === "string" ? [leg.harness] : [],
    );
  });
}

/** One profile's layers merged, or undefined when no layer has the file. */
function readProfile(
  dirs: readonly string[],
  name: string,
  findings: Finding[],
): { file: string; data: unknown } | undefined {
  let merged: { file: string; data: unknown } | undefined;
  for (const dir of dirs) {
    const file = path.join(dir, `${name}.yaml`);
    const layer = readLayer(file);
    findings.push(...layer.findings);
    if (layer.data === undefined) continue;
    merged = {
      file,
      data: deepMerge(merged?.data ?? {}, layer.data, { nullDeletes: true }),
    };
  }
  return merged;
}

/** Every named profile with its layers merged, for the schema gate. */
export function allHarnessProfiles(
  dirs: readonly string[],
  findings: Finding[],
): { file: string; data: unknown }[] {
  const names = new Set(
    harnessProfileFiles(dirs).map((file) => path.basename(file, ".yaml")),
  );
  return [...names].flatMap((name) => readProfile(dirs, name, findings) ?? []);
}

/** An entry that names its own agent command is complete without a profile. */
function bindsAgent(entry: unknown): boolean {
  return (
    isJsonObject(entry) &&
    isJsonObject(entry.acpx) &&
    typeof entry.acpx.agent === "string"
  );
}

/** Whether one run file gives a harness an entry or an alias. */
function declaresHarness(
  data: Record<string, unknown>,
  harness: string,
): boolean {
  return (
    (isJsonObject(data.harnesses) && isJsonObject(data.harnesses[harness])) ||
    aliasHarnesses(data.aliases).includes(harness)
  );
}

/**
 * Where a harness's profile joins an outermost-first `extends` chain: below
 * every file, or right above the last file that removed the harness with
 * `null`. Undefined when no file above that one declares it again.
 */
export function profilePosition(
  chain: readonly Record<string, unknown>[],
  harness: string,
): number | undefined {
  const removed = chain.findIndex(
    ({ harnesses }) =>
      harnesses === null ||
      (isJsonObject(harnesses) && harnesses[harness] === null),
  );
  if (removed === -1) return chain.length;
  return chain.slice(0, removed).some((data) => declaresHarness(data, harness))
    ? removed
    : undefined;
}

/** The outermost run file that names the harness's profile. */
function profileNamedIn(
  chain: readonly { file: string; data: unknown }[],
  harness: string,
): string {
  const source = chain.find(({ data }) => {
    const entries = isJsonObject(data) ? data.harnesses : undefined;
    const entry = isJsonObject(entries) ? entries[harness] : undefined;
    return isJsonObject(entry) && typeof entry.profile === "string";
  });
  return source?.file ?? "";
}

const warnedSkips = new Set<string>();

/** Says once that an entry named like a profile does not build on it. */
function warnSkippedProfile(harness: string, dirs: readonly string[]): void {
  if (warnedSkips.has(harness)) return;
  const known = dirs.some((dir) =>
    fs.existsSync(path.join(dir, `${harness}.yaml`)),
  );
  if (!known) return;
  warnedSkips.add(harness);
  logger.warn(
    `[factory] harnesses.${harness} binds its own acpx.agent, so the "${harness}" harness profile is not applied; add \`profile: ${harness}\` to build on it`,
  );
}

/**
 * The profiles a merged run config uses.
 * `chain` holds the run files, outermost first.
 * An entry names one with `profile`;
 * absent, the harness id names it, so an alias on a shipped harness needs no
 * entry at all, unless the entry binds its own `acpx.agent`.
 * Only an explicit name must exist.
 */
export function harnessProfiles(
  run: Record<string, unknown>,
  chain: readonly { file: string; data: unknown }[],
  dirs: readonly string[],
  findings: Finding[],
): HarnessProfile[] {
  const entries = isJsonObject(run.harnesses) ? run.harnesses : {};
  const ids = new Set([
    ...Object.keys(entries),
    ...aliasHarnesses(run.aliases),
  ]);
  const profiles: HarnessProfile[] = [];
  for (const harness of ids) {
    const entry = entries[harness];
    const named = isJsonObject(entry) ? entry.profile : undefined;
    if (named === undefined && bindsAgent(entry)) {
      warnSkippedProfile(harness, dirs);
      continue;
    }
    const name = typeof named === "string" ? named : harness;
    const profile = PROFILE_NAME.test(name)
      ? readProfile(dirs, name, findings)
      : undefined;
    if (profile) {
      profiles.push({ harness, ...profile });
    } else if (typeof named === "string") {
      findings.push({
        file: profileNamedIn(chain, harness),
        key: `harnesses.${harness}.profile`,
        message: `no harness profile "${named}" under ${dirs.join(" or ")}`,
      });
    }
  }
  return profiles;
}
