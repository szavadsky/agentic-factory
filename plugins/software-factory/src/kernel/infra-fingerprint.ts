/**
 * Host-fault identity and the launch-scoped verdict epoch for gate-start
 * failures. A host fault (the shell scratch pinning every gate to exit
 * 126/127) is not a property of the task that happened to run it first, so
 * its identity is the complete unordered set of (gate, normalised cause)
 * pairs, with no task slug. Task-specific infra such as a gate timeout keeps
 * the per-slug identity in infra-handling.
 *
 * The verdict/handling cache lives only in memory, keyed by the launch's
 * runtime: a relaunch gets a fresh infra turn instead of replaying a stale
 * verdict for a host that may have healed, while the spent slugless incident
 * still persists in infra-handling.yaml so a repeat escalates (see
 * infra-handling). The epoch holds a single cause: a different fingerprint
 * or a gate run with no infra-class failure ends it.
 */
import type { CheckResult } from "../core/checks/types.js";
import { isInfraCheck } from "./gate-predicates.js";
import { isKilledGate, isTimeoutGate } from "./infra-gates.js";
import type { HostFaultVerdict } from "./infra-fingerprint-types.js";
import type { KernelRuntime } from "./types.js";

const ANSI = new RegExp("\\u001b\\[[0-9;]*m", "g");
/** Windows absolute paths and UNC roots name a worktree, never the fault. */
const WINDOWS_PATH = /\\\\[^\s'")\]]+|[A-Za-z]:\\[^\s'")\]]+/g;
/** A POSIX absolute path; its prefix is a run root, never part of the fault. */
const POSIX_PATH = /(?<![\w:/])\/(?:[^\s:'"()/]+\/)+[^\s:'"()/]+/g;

/** Normalises one cause line so the same host fault reads the same from any worktree. */
export function normaliseGateStartCause(line: string): string {
  return line
    .replace(ANSI, "")
    .replace(WINDOWS_PATH, "<path>")
    .replace(POSIX_PATH, "<path>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 200);
}

/**
 * Whether a failure is a gate that could not start: the shell's
 * cannot-execute codes (126/127), or an infra-stamped start failure carrying
 * its cause line. A timeout or a host kill is never a shared gate-start host fault.
 */
export function isGateStartFailure(check: CheckResult): boolean {
  if (check.ok || isTimeoutGate(check) || isKilledGate(check)) return false;
  if (/exit 12[67]/.test(check.summary)) return true;
  const details =
    typeof check.details === "object" && check.details !== null
      ? (check.details as { cause?: unknown })
      : undefined;
  if (
    typeof details?.cause === "string" &&
    details.cause.trim().length > 0 &&
    !/timed out/i.test(details.cause)
  ) {
    return true;
  }
  return /could not start|cannot execute/i.test(check.summary);
}

/** True when a failing check is a gate wall timeout or a host kill. */
function isTimeoutOrKilledGate(check: CheckResult): boolean {
  return !check.ok && (isTimeoutGate(check) || isKilledGate(check));
}

/**
 * The fault-policy identity for gate timeouts and host kills: targets are the
 * sorted unique gate names, and the signature coalesces each gate's host-owned
 * summary (never noisy runner output). Undefined unless every failure is
 * infra-class and every failure is a timeout or host kill.
 */
export function gateFaultTarget(
  red: readonly CheckResult[],
): { target: string; signature: string } | undefined {
  if (red.length === 0) return undefined;
  if (!red.every(isInfraCheck) || !red.every(isTimeoutOrKilledGate)) {
    return undefined;
  }
  const unique = new Map<string, readonly [string, string]>();
  for (const check of red) {
    const pair = [check.name, normaliseGateStartCause(check.summary)] as const;
    unique.set(JSON.stringify(pair), pair);
  }
  const pairs = [...unique.values()].sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
  });
  return {
    target: [...new Set(pairs.map(([name]) => name))].join(","),
    signature: JSON.stringify(pairs),
  };
}

/** The first cause line a start failure reports, before normalisation. */
function gateStartCauseLine(check: CheckResult): string {
  const details =
    typeof check.details === "object" && check.details !== null
      ? (check.details as { cause?: unknown; error?: unknown })
      : undefined;
  const candidates = [
    details?.cause,
    details?.error,
    check.output,
    check.summary,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const line = candidate
      .split(/\r?\n/)
      .map((part) => part.trim())
      .find((part) => part.length > 0);
    if (line !== undefined) return line;
  }
  return check.summary.trim();
}

/**
 * The host-fault fingerprint for a set of new gate failures: the deduped
 * set of [gate, normalised cause] pairs for every failure, sorted by gate
 * then cause and JSON-encoded, so reordering coalesces but any gate's
 * cause change (including swaps between gates) yields a new fingerprint.
 * Undefined unless every failure is infra-class and every failure is a
 * gate-start failure, so timeouts and mixed runs keep per-slug handling.
 */
export function hostFaultFingerprint(
  red: readonly CheckResult[],
): string | undefined {
  if (red.length === 0) return undefined;
  if (!red.every(isInfraCheck) || !red.every(isGateStartFailure)) {
    return undefined;
  }
  const unique = new Map<string, readonly [string, string]>();
  for (const check of red) {
    const pair = [
      check.name,
      normaliseGateStartCause(gateStartCauseLine(check)),
    ] as const;
    unique.set(JSON.stringify(pair), pair);
  }
  const pairs = [...unique.values()].sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
  });
  return JSON.stringify(pairs);
}

const verdictsByRuntime = new WeakMap<
  KernelRuntime,
  Map<string, HostFaultVerdict>
>();
const flightsByRuntime = new WeakMap<
  KernelRuntime,
  Map<string, Promise<unknown>>
>();

function verdictMap(runtime: KernelRuntime): Map<string, HostFaultVerdict> {
  let map = verdictsByRuntime.get(runtime);
  if (!map) {
    map = new Map();
    verdictsByRuntime.set(runtime, map);
  }
  return map;
}

/** The cached verdict for a host fingerprint in this launch, if the epoch holds it. */
export function getHostVerdict(
  runtime: KernelRuntime,
  fingerprint: string,
): HostFaultVerdict | undefined {
  return verdictMap(runtime).get(fingerprint);
}

/**
 * Records a host verdict as the epoch's only entry: a new cause ends the
 * previous cause's epoch, so a later recurrence of the old cause earns a
 * fresh turn. For the same fingerprint, any already-decided handling,
 * reason, and concernForwarded on the existing entry are preserved when
 * the new verdict does not supply them.
 */
export function rememberHostVerdict(
  runtime: KernelRuntime,
  verdict: HostFaultVerdict,
): HostFaultVerdict {
  const map = verdictMap(runtime);
  const existing = map.get(verdict.fingerprint);
  map.clear();
  const stored = existing
    ? {
        ...verdict,
        handling: verdict.handling ?? existing.handling,
        reason: verdict.reason ?? existing.reason,
        concernForwarded: verdict.concernForwarded ?? existing.concernForwarded,
      }
    : verdict;
  map.set(verdict.fingerprint, stored);
  return stored;
}

/** Drops every cached verdict except one fingerprint's (the cause changed). */
export function dropHostVerdictsExcept(
  runtime: KernelRuntime,
  fingerprint: string,
): void {
  const map = verdictMap(runtime);
  for (const key of [...map.keys()]) {
    if (key !== fingerprint) map.delete(key);
  }
}

/** Ends the epoch: a gate run completed with no infra-class failure. */
export function clearHostEpoch(runtime: KernelRuntime): void {
  verdictMap(runtime).clear();
}

function flightMap(runtime: KernelRuntime): Map<string, Promise<unknown>> {
  let map = flightsByRuntime.get(runtime);
  if (!map) {
    map = new Map();
    flightsByRuntime.set(runtime, map);
  }
  return map;
}

/**
 * Single-flight for one host-fault turn: concurrent callers with the same
 * key await the one in-flight `work` instead of each starting a turn. The
 * entry is registered synchronously, before `work` runs, so callers that
 * arrive in the same tick join rather than race a second leader.
 */
export function singleFlightHostFault<T>(
  runtime: KernelRuntime,
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  const flights = flightMap(runtime);
  const existing = flights.get(key);
  if (existing) return existing as Promise<T>;
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  flights.set(key, promise as Promise<unknown>);
  void (async () => {
    try {
      resolve(await work());
    } catch (error) {
      reject(error);
    }
  })();
  const cleanup = () => {
    if (flights.get(key) === promise) flights.delete(key);
  };
  void promise.then(cleanup, cleanup);
  return promise;
}
