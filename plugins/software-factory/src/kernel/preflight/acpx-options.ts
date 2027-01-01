/** Acpx option pre-flight findings: blocking only when they leave a needed role with no other leg harness. */

import { acpxOptionProblems } from "../../harness/acpx/options.js";
import type { AliasConfig, HarnessConfig } from "../types.js";
import type { Finding } from "../findings.js";
import { aliasStaticLegs } from "./effective.js";

/**
 * Harnesses whose `options` shape is malformed: an `acpx` entry with a
 * `shape` problem. Such a harness is malformed as a whole.
 */
function malformedHarnessIds(
  harnesses: Record<string, HarnessConfig> | undefined,
): Set<string> {
  const malformed = new Set<string>();
  for (const [id, entry] of Object.entries(harnesses ?? {})) {
    if (!entry?.acpx) continue;
    if (
      acpxOptionProblems(entry.options).some(
        (problem) => problem.kind === "shape",
      )
    ) {
      malformed.add(id);
    }
  }
  return malformed;
}

/**
 * Whether a malformed harness leaves a needed role with no other leg
 * harness: some needed alias has a static leg that includes `id` and every
 * harness in that leg is malformed.
 */
function malformedHarnessBlocksRole(
  id: string,
  malformed: ReadonlySet<string>,
  aliases: Record<string, AliasConfig>,
  needed: ReadonlySet<string>,
): boolean {
  for (const alias of needed) {
    if (!aliases[alias]) continue;
    const legHarnesses = [...aliasStaticLegs(aliases, alias).harnesses];
    if (!legHarnesses.includes(id)) continue;
    if (legHarnesses.every((harness) => malformed.has(harness))) {
      return true;
    }
  }
  return false;
}

/**
 * The acpx adapter reads `options.args`, `options.env` and `options.envAppend`.
 * Unknown keys and problems on entries no needed alias uses are warnings; a
 * malformed harness refuses the launch only when it leaves a needed role no
 * other leg harness, by its config path, before an adapter is constructed or
 * a child is spawned.
 */
export function acpxOptionFindings(
  harnesses: Record<string, HarnessConfig> | undefined,
  aliases: Record<string, AliasConfig>,
  needed: ReadonlySet<string>,
  file: string,
): Finding[] {
  const malformed = malformedHarnessIds(harnesses);
  const findings: Finding[] = [];
  for (const [id, entry] of Object.entries(harnesses ?? {})) {
    if (!entry.acpx) continue;
    for (const problem of acpxOptionProblems(entry.options)) {
      findings.push({
        file,
        key: `harnesses.${id}.options.${problem.key}`,
        message: problem.message,
        scope:
          problem.kind === "shape" &&
          malformedHarnessBlocksRole(id, malformed, aliases, needed)
            ? "blocking"
            : "warning",
      });
    }
  }
  return findings;
}
