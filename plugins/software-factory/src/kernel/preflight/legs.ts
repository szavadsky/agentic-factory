/** The leg probe: one alias's primary and fallback legs, binary, effort and auth. */
import { resolveAliases } from "../preflight-aliases.js";
import type { AliasContext } from "../preflight-aliases.js";
import type { Finding } from "../findings.js";
import type { AliasConfig } from "../types.js";
import { harnessBinaries } from "./config.js";
import {
  classifyBinaryFindings,
  effectiveFlow,
  staticRoleFindings,
} from "./effective.js";
import { launchBinaries } from "./non-model.js";
import type { LegProbeInput, LegProbeResult } from "./types.js";

/**
 * Probes every leg of every configured alias: the harness binary, the
 * configured model and effort, and the leg's auth health. Every leg issue
 * warns, an uncertain probe never refuses, and only a needed role whose every
 * leg is confirmed unusable refuses by name. Reads only configs, harnesses
 * and the caller's live task flows.
 */
export async function probeLegs(input: LegProbeInput): Promise<LegProbeResult> {
  const findings: Finding[] = [];
  let unavailable = input.unavailable ?? new Set<string>();
  const registered = new Set(input.harnesses.keys());
  const effective = effectiveFlow(
    input.configs,
    input.slowFastMode,
    input.taskFlows,
  );
  let checkedBinaries: Record<string, string | undefined> | undefined;
  if (input.binaries !== undefined) {
    checkedBinaries = launchBinaries(
      input.configs.run.aliases,
      registered,
      input.binaries,
    );
    const checked = harnessBinaries(
      input.configs,
      input.files,
      checkedBinaries,
    );
    findings.push(...checked.findings);
    unavailable = new Set([...unavailable, ...checked.unavailable]);
  }
  const staticRoles = staticRoleFindings({
    configs: input.configs,
    effective,
    registered,
    unavailable,
    file: input.files.run,
  });
  if (input.binaries !== undefined) {
    classifyBinaryFindings(
      findings,
      checkedBinaries,
      staticRoles.blockedHarnesses,
    );
    findings.push(...staticRoles.findings);
  }
  const ctx: AliasContext = {
    files: input.files,
    harnesses: input.harnesses,
    unavailable,
    probeCache: new Map(),
    authCache: new Map(),
    legProbeCache: new Map(),
  };
  const resolved = await resolveAliases(
    ctx,
    input.configs.run.aliases as Record<string, AliasConfig>,
    { needed: effective.needed, staticDead: staticRoles.staticDead },
  );
  findings.push(...resolved.findings);
  return { findings, warnings: resolved.warnings };
}
