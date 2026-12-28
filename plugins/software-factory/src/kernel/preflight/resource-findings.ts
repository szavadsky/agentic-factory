/** Pre-flight validation for configured gate resource minimums against machine capacity. */

import {
  readMachineCapacity,
  unmeetableMinimums,
} from "../../core/lease-resources.js";
import type { MachineCapacity } from "../../core/lease-store-types.js";
import type { Finding } from "../findings.js";
import type { ConfigBundle } from "../types.js";

/** Reports any gate resource minimum that this machine's total capacity can never satisfy. */
export function resourceMinimumFindings(
  configs: ConfigBundle,
  repoFile: string,
  capacity: MachineCapacity = readMachineCapacity(),
): Finding[] {
  const findings: Finding[] = [];
  for (const gate of configs.repo.gates) {
    for (const issue of unmeetableMinimums(gate.minimum, capacity)) {
      findings.push({
        file: repoFile,
        key: `gates.${gate.id}.minimum.${issue.resource}`,
        message: issue.message,
      });
    }
  }
  return findings;
}
