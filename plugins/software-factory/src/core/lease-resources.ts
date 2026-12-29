/**
 * Machine resource measurement, reservation accounting and unmeetable-minimum
 * checks for the lease store and pre-flight.
 *
 * CPU use is measured from `os.cpus()` times on every platform. The load
 * average counts runnable and blocked tasks over the last minute, so it keeps
 * reporting a busy host long after the CPUs are idle again.
 */

import nodeOs from "node:os";
import { hostOs } from "./os/index.js";
import type {
  CpuHistory,
  CpuTimesSample,
  LeaseResourceKind,
  LeaseResourceMinimum,
  LeaseRow,
  LeaseWaitReason,
  MachineCapacity,
  MachineResourceSnapshot,
  ReservedResources,
  ResourceProbeDeps,
  UnmeetableMinimum,
} from "./lease-store-types.js";

/** Window of a one-shot CPU reading; a much shorter one is too noisy to decide on. */
const DEFAULT_CPU_SAMPLE_MS = 300;
/** Window of a repeated reading, diffed against the previous one without sleeping. */
const CPU_WINDOW_MS = 1_000;
const BYTES_PER_MIB = 1024 * 1024;
const RESOURCE_KINDS: readonly LeaseResourceKind[] = [
  "cores",
  "memoryMb",
  "cpuPercent",
];

/** How long a held lease's reservation stands before measured load replaces it (ms). */
export const LEASE_RESERVATION_WINDOW_MS = 60_000;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** True when at least one resource minimum field is set. */
export function hasResourceMinimum(
  minimum: LeaseResourceMinimum | undefined,
): minimum is LeaseResourceMinimum {
  return (
    minimum !== undefined &&
    (minimum.cores !== undefined ||
      minimum.memoryMb !== undefined ||
      minimum.cpuPercent !== undefined)
  );
}

/** True when `minimum` requests a positive share of `kind`. */
export function requestsPositiveResource(
  minimum: LeaseResourceMinimum | undefined,
  kind: LeaseResourceKind,
): boolean {
  const value = minimum?.[kind];
  return value !== undefined && value > 0;
}

/** Extracts `LeaseResourceMinimum` from a SQLite row, or `undefined` if all null. */
export function minimumFromRow(
  row: Pick<LeaseRow, "min_cores" | "min_memory_mb" | "min_cpu_percent">,
): LeaseResourceMinimum | undefined {
  const min: LeaseResourceMinimum = {};
  if (row.min_cores !== null) min.cores = row.min_cores;
  if (row.min_memory_mb !== null) min.memoryMb = row.min_memory_mb;
  if (row.min_cpu_percent !== null) min.cpuPercent = row.min_cpu_percent;
  return Object.keys(min).length > 0 ? min : undefined;
}

/** Aggregates cumulative idle and total CPU ticks across all logical cores. */
export function cpuTimesSnapshot(
  cpus: readonly {
    times: {
      user: number;
      nice: number;
      sys: number;
      idle: number;
      irq: number;
    };
  }[],
): CpuTimesSample {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

/** Computes busy CPU fraction (0–1) from two sequential `cpuTimesSnapshot` readings. */
export function cpuBusyFractionFromSamples(
  first: CpuTimesSample,
  second: CpuTimesSample,
): number {
  const totalDelta = second.total - first.total;
  const idleDelta = second.idle - first.idle;
  if (!Number.isFinite(totalDelta) || totalDelta <= 0) return 0;
  const busy = 1 - Math.max(0, idleDelta) / totalDelta;
  return Math.min(1, Math.max(0, busy));
}

/** Reads static machine capacity (cores and total MiB) synchronously without sleeping. */
export function readMachineCapacity(
  deps: Pick<ResourceProbeDeps, "cpus" | "totalmem"> = {},
): MachineCapacity {
  const totalCores = (deps.cpus ?? nodeOs.cpus)().length;
  const totalMemoryMb = round2(
    (deps.totalmem ?? nodeOs.totalmem)() / BYTES_PER_MIB,
  );
  return { totalCores, totalMemoryMb };
}

/**
 * Samples live machine resources. A caller that samples repeatedly passes the
 * same `history`: only its first CPU reading sleeps, later ones cover the time
 * since the previous one. Free fields are omitted when their sampling is
 * disabled.
 */
export async function sampleMachineResources(
  deps: ResourceProbeDeps = {},
  options: {
    sampleCpu?: boolean;
    sampleMemory?: boolean;
    history?: CpuHistory;
  } = {},
): Promise<MachineResourceSnapshot> {
  const readCpus = deps.cpus ?? nodeOs.cpus;
  const readTotalmem = deps.totalmem ?? nodeOs.totalmem;
  const readFreemem = deps.freemem ?? (() => hostOs().availableMemoryBytes());
  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const firstCpus = readCpus();
  const totalCores = firstCpus.length;
  const totalMemoryMb = round2(readTotalmem() / BYTES_PER_MIB);
  const freeMemoryMb =
    options.sampleMemory !== false
      ? round2(Math.max(0, readFreemem() / BYTES_PER_MIB))
      : undefined;

  let busyFraction: number | undefined;
  if (totalCores > 0 && options.sampleCpu !== false) {
    let reading = options.history?.previous;
    if (reading === undefined) {
      const first = cpuTimesSnapshot(firstCpus);
      await sleep(deps.cpuSampleMs ?? DEFAULT_CPU_SAMPLE_MS);
      const times = cpuTimesSnapshot(readCpus());
      const busy = cpuBusyFractionFromSamples(first, times);
      reading = { times, busy, at: performance.now() };
    } else if (performance.now() - reading.at >= CPU_WINDOW_MS) {
      const times = cpuTimesSnapshot(firstCpus);
      const busy = cpuBusyFractionFromSamples(reading.times, times);
      reading = { times, busy, at: performance.now() };
    }
    if (options.history !== undefined) options.history.previous = reading;
    busyFraction = reading.busy;
  }

  return {
    totalCores,
    totalMemoryMb,
    ...(freeMemoryMb !== undefined ? { freeMemoryMb } : {}),
    ...(busyFraction !== undefined
      ? {
          freeCores: round2(Math.max(0, totalCores * (1 - busyFraction))),
          freeCpuPercent: round2(
            Math.min(100, Math.max(0, (1 - busyFraction) * 100)),
          ),
        }
      : {}),
  };
}

/** Reports every field in `minimum` that this machine's total capacity can never satisfy. */
export function unmeetableMinimums(
  minimum: LeaseResourceMinimum | undefined,
  capacity: MachineCapacity,
): UnmeetableMinimum[] {
  if (minimum === undefined) return [];
  const issues: UnmeetableMinimum[] = [];
  if (minimum.cores !== undefined && minimum.cores > capacity.totalCores) {
    issues.push({
      resource: "cores",
      requested: minimum.cores,
      total: capacity.totalCores,
      message: `minimum.cores (${minimum.cores}) exceeds this machine's ${capacity.totalCores} core(s)`,
    });
  }
  if (
    minimum.memoryMb !== undefined &&
    minimum.memoryMb > capacity.totalMemoryMb
  ) {
    issues.push({
      resource: "memoryMb",
      requested: minimum.memoryMb,
      total: capacity.totalMemoryMb,
      message: `minimum.memoryMb (${minimum.memoryMb}) exceeds this machine's ${capacity.totalMemoryMb} MB memory`,
    });
  }
  if (minimum.cpuPercent !== undefined && minimum.cpuPercent > 100) {
    issues.push({
      resource: "cpuPercent",
      requested: minimum.cpuPercent,
      total: 100,
      message: `minimum.cpuPercent (${minimum.cpuPercent}) exceeds 100%`,
    });
  }
  return issues;
}

/** Sums resource reservations across held lease rows within the reservation window. */
export function sumReservedResources(
  leases: readonly LeaseRow[],
  now: number = Date.now(),
): ReservedResources {
  let cores = 0;
  let memoryMb = 0;
  let cpuPercent = 0;
  for (const row of leases) {
    if (row.state !== "held") continue;
    if (
      row.granted_at === null ||
      now - row.granted_at >= LEASE_RESERVATION_WINDOW_MS
    ) {
      continue;
    }
    cores += row.min_cores ?? 0;
    memoryMb += row.min_memory_mb ?? 0;
    cpuPercent += row.min_cpu_percent ?? 0;
  }
  return { cores, memoryMb, cpuPercent };
}

/** Adds one granted lease's minimum to `reserved` in place. */
export function addReservedResources(
  reserved: ReservedResources,
  minimum: LeaseResourceMinimum | undefined,
): void {
  if (minimum === undefined) return;
  reserved.cores += minimum.cores ?? 0;
  reserved.memoryMb += minimum.memoryMb ?? 0;
  reserved.cpuPercent += minimum.cpuPercent ?? 0;
}

/** Returns the sampled free amount of `kind`, or `undefined` when unavailable. */
function resourceFreeValue(
  kind: LeaseResourceKind,
  snapshot: MachineResourceSnapshot,
): number | undefined {
  return kind === "cores"
    ? snapshot.freeCores
    : kind === "memoryMb"
      ? snapshot.freeMemoryMb
      : snapshot.freeCpuPercent;
}

/** Returns the total capacity for `kind` used in wait-reason diagnostics. */
function resourceTotalValue(
  kind: LeaseResourceKind,
  snapshot: MachineResourceSnapshot,
): number {
  return kind === "cores"
    ? snapshot.totalCores
    : kind === "memoryMb"
      ? snapshot.totalMemoryMb
      : 100;
}

/**
 * Returns every resource kind positively requested by `minimum` whose free
 * amount is unknown because sampling was skipped, denied, or omitted from the
 * snapshot.
 */
export function unsampledResourceKinds(
  minimum: LeaseResourceMinimum | undefined,
  snapshot: MachineResourceSnapshot | undefined,
): LeaseResourceKind[] {
  if (!hasResourceMinimum(minimum)) return [];
  return RESOURCE_KINDS.filter(
    (kind) =>
      requestsPositiveResource(minimum, kind) &&
      (snapshot === undefined ||
        resourceFreeValue(kind, snapshot) === undefined),
  );
}

/**
 * True when `reasons` come solely from unknown (unsampled) resource
 * measurements or a missing snapshot; any semaphore reason or reason for a
 * sampled resource kind means the wait is genuinely blocked.
 */
export function blockedOnlyByUnsampledResources(
  minimum: LeaseResourceMinimum | undefined,
  reasons: readonly LeaseWaitReason[],
  needsResources: boolean | undefined,
  snapshot: MachineResourceSnapshot | undefined,
): boolean {
  if (reasons.some((reason) => reason.kind === "semaphore")) return false;
  if (needsResources) return true;
  if (reasons.length === 0) return false;
  const unsampled = new Set(unsampledResourceKinds(minimum, snapshot));
  return reasons.every(
    (reason) => reason.kind !== "semaphore" && unsampled.has(reason.kind),
  );
}

/** Returns wait reasons for any resource minimum that cannot currently be met or is reserved by a starved waiter. */
export function resourceWaitReasons(
  minimum: LeaseResourceMinimum | undefined,
  snapshot: MachineResourceSnapshot,
  reserved: ReservedResources,
  reservedResources: ReadonlySet<LeaseResourceKind>,
): LeaseWaitReason[] {
  if (!hasResourceMinimum(minimum)) return [];
  const reasons: LeaseWaitReason[] = [];
  for (const kind of RESOURCE_KINDS) {
    const required = minimum[kind];
    if (required === undefined || required <= 0) continue;
    const free = resourceFreeValue(kind, snapshot);
    const total = resourceTotalValue(kind, snapshot);
    const reservedAmt = round2(reserved[kind]);
    const available =
      free === undefined ? 0 : round2(Math.max(0, free - reserved[kind]));
    if (available < required) {
      reasons.push({ kind, required, available, reserved: reservedAmt, total });
    } else if (reservedResources.has(kind)) {
      reasons.push({
        kind,
        required,
        available,
        reserved: reservedAmt,
        total,
        reservedByStarved: true,
      });
    }
  }
  return reasons;
}

/** True when two resource minimums share at least one positive resource requirement. */
export function overlapsResources(
  a: LeaseResourceMinimum | undefined,
  b: LeaseResourceMinimum | undefined,
): boolean {
  if (a === undefined || b === undefined) return false;
  return RESOURCE_KINDS.some(
    (kind) =>
      requestsPositiveResource(a, kind) && requestsPositiveResource(b, kind),
  );
}

/** Parses persisted `waiting_for` JSON from a lease row. */
export function parseWaitingFor(
  raw: string | null,
): LeaseWaitReason[] | undefined {
  if (raw === null) return undefined;
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
  return parsed as LeaseWaitReason[];
}

/** Merges the positive resource requirements of all minimums, taking the max per kind. */
export function unionResourceMinimums(
  minimums: readonly (LeaseResourceMinimum | undefined)[],
): LeaseResourceMinimum | undefined {
  const union: LeaseResourceMinimum = {};
  for (const minimum of minimums) {
    if (minimum === undefined) continue;
    for (const kind of RESOURCE_KINDS) {
      const value = minimum[kind];
      if (value !== undefined && value > 0 && value > (union[kind] ?? 0)) {
        union[kind] = value;
      }
    }
  }
  return hasResourceMinimum(union) ? union : undefined;
}

/** Samples every resource kind requested by any of `minimums`. */
export async function sampleResourcesForMinimums(
  minimums: readonly (LeaseResourceMinimum | undefined)[],
  override?: (
    minimum: LeaseResourceMinimum | undefined,
  ) => MachineResourceSnapshot | Promise<MachineResourceSnapshot>,
  history?: CpuHistory,
): Promise<MachineResourceSnapshot | undefined> {
  const minimum = unionResourceMinimums(minimums);
  if (!hasResourceMinimum(minimum)) return undefined;
  const sampleCpu =
    requestsPositiveResource(minimum, "cores") ||
    requestsPositiveResource(minimum, "cpuPercent");
  const sampleMemory = requestsPositiveResource(minimum, "memoryMb");
  return override !== undefined
    ? await override(minimum)
    : await sampleMachineResources(undefined, {
        sampleCpu,
        sampleMemory,
        ...(history !== undefined ? { history } : {}),
      });
}

/** Formats wait reasons into a concise diagnostic string for errors and logs. */
export function formatWaitReasons(reasons: readonly LeaseWaitReason[]): string {
  return reasons
    .map((reason) => {
      if (reason.kind === "semaphore") {
        const suffix = reason.reservedByStarved
          ? ", reserved by starved waiter"
          : "";
        return `semaphore ${reason.scope}:${reason.name} (${reason.held}/${reason.limit}${suffix})`;
      }
      const suffix = reason.reservedByStarved
        ? ", reserved by starved waiter"
        : "";
      return `${reason.kind} (need ${reason.required}, available ${reason.available}, reserved ${reason.reserved}, total ${reason.total}${suffix})`;
    })
    .join("; ");
}
