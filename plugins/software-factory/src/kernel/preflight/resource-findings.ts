/** Pre-flight validation for configured gate resource minimums against machine capacity and availability. */

import { readLeaseStoreStatus } from "../../core/lease-store.js";
import {
  addReservedResources,
  readMachineCapacity,
  resourceWaitReasons,
  sampleMachineResources,
  unmeetableMinimums,
} from "../../core/lease-resources.js";
import type {
  MachineCapacity,
  MachineResourceSnapshot,
  ReservedResources,
} from "../../core/lease-store-types.js";
import type { Finding } from "../findings.js";
import type { ConfigBundle } from "../types.js";

interface ResourceMinimumProbe {
  capacity?: MachineCapacity;
  snapshot?: MachineResourceSnapshot;
  reserved?: ReservedResources;
}

const NO_RESERVATIONS: ReservedResources = {
  cores: 0,
  memoryMb: 0,
  cpuPercent: 0,
};

function heldReservations(): ReservedResources {
  const reserved: ReservedResources = { cores: 0, memoryMb: 0, cpuPercent: 0 };
  for (const hold of readLeaseStoreStatus().holds) {
    addReservedResources(reserved, hold.minimum);
  }
  return reserved;
}

/**
 * Reports gate resource minimums that this machine can never meet and minimums
 * that only exceed current availability as warnings. All findings are warnings,
 * not blocking.
 * Current availability is measured free resources minus live lease reservations.
 */
export async function resourceMinimumFindings(
  configs: ConfigBundle,
  repoFile: string,
  probe: ResourceMinimumProbe = {},
): Promise<Finding[]> {
  const gates = configs.repo.gates.filter((gate) => gate.minimum !== undefined);
  if (gates.length === 0) return [];
  const capacity = probe.capacity ?? probe.snapshot ?? readMachineCapacity();
  const needsCpu = gates.some(
    (gate) =>
      gate.minimum?.cores !== undefined ||
      gate.minimum?.cpuPercent !== undefined,
  );
  const snapshot =
    probe.snapshot ??
    (probe.capacity
      ? {
          totalCores: probe.capacity.totalCores,
          totalMemoryMb: probe.capacity.totalMemoryMb,
          freeCores: probe.capacity.totalCores,
          freeMemoryMb: probe.capacity.totalMemoryMb,
          freeCpuPercent: 100,
        }
      : await sampleMachineResources(undefined, { sampleCpu: needsCpu }));
  const reserved =
    probe.reserved ??
    (probe.snapshot || probe.capacity ? NO_RESERVATIONS : heldReservations());
  const findings: Finding[] = [];
  for (const gate of gates) {
    const unmeetable = unmeetableMinimums(gate.minimum, capacity);
    const impossible = new Set(unmeetable.map((issue) => issue.resource));
    for (const issue of unmeetable) {
      findings.push({
        file: repoFile,
        key: `gates.${gate.id}.minimum.${issue.resource}`,
        message: issue.message,
        scope: "warning",
      });
    }
    const reasons = resourceWaitReasons(
      gate.minimum,
      snapshot,
      reserved,
      new Set(),
    );
    for (const reason of reasons) {
      if (reason.kind === "semaphore" || impossible.has(reason.kind)) continue;
      findings.push({
        file: repoFile,
        key: `gates.${gate.id}.minimum.${reason.kind}`,
        message: `minimum.${reason.kind} (${reason.required}) is not currently available on this machine (${reason.available} available, ${reason.reserved} reserved, ${reason.total} total)`,
        scope: "warning",
      });
    }
  }
  return findings;
}
