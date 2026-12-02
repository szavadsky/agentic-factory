/** The leg probe: one alias's primary and fallback legs, binary, effort and auth. */

import { checkScouts, resolveAliases } from "../preflight-aliases.js";
import type { AliasContext } from "../preflight-aliases.js";
import type { Finding } from "../findings.js";
import { harnessBinaries } from "./config.js";
import { launchBinaries } from "./non-model.js";
import type { LegProbeInput, LegProbeResult } from "./types.js";

/**
 * Probes every leg of every configured alias: the harness binary, the
 * configured model and effort, and the leg's auth health. A leg whose auth
 * failed is dropped from every chain and reported only when its alias has no
 * live leg left. Needs no launch state: configs and harnesses are all it reads.
 */
export async function probeLegs(input: LegProbeInput): Promise<LegProbeResult> {
  const findings: Finding[] = [];
  let unavailable = input.unavailable ?? new Set<string>();
  if (input.binaries !== undefined) {
    const registered = new Set(input.harnesses.keys());
    const checked = harnessBinaries(
      input.configs,
      input.files,
      launchBinaries(input.configs.run.aliases, registered, input.binaries),
    );
    findings.push(...checked.findings);
    unavailable = new Set([...unavailable, ...checked.unavailable]);
  }
  const ctx: AliasContext = {
    findings,
    files: input.files,
    harnesses: input.harnesses,
    catalog: input.catalog,
    unavailable,
    modelCache: new Map<string, Promise<boolean>>(),
    probeCache: new Map(),
    authCache: new Map(),
  };
  const deadAuth = await resolveAliases(ctx, input.configs.run.aliases);
  await checkScouts(ctx, input.configs);
  return { findings, deadAuth };
}
