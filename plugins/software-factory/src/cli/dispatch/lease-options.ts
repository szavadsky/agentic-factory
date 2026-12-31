/** Lease CLI options shared by `factory lease run` and `factory lease acquire`. */

import type { ValueOptionSpec } from "./types.js";

function parseNonNegative(flag: string, value: string): number {
  if (value.trim() === "") {
    throw new Error(`${flag} requires a non-negative number, got ""`);
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${flag} requires a non-negative number, got "${value}"`);
  }
  return n;
}

function parseFinite(flag: string, value: string): number {
  if (value.trim() === "") {
    throw new Error(`${flag} requires a finite number, got ""`);
  }
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new Error(`${flag} requires a finite number, got "${value}"`);
  }
  return n;
}

export const semaphore: ValueOptionSpec = {
  type: "string",
  flag: "--semaphore",
  value: "<name[=max]>",
  description:
    "Semaphore permit to acquire (repeatable; bare name reads config)",
  multiple: true,
  apply: (result, value) => {
    if (!value.trim()) {
      throw new Error("--semaphore requires <name[=max]>");
    }
    result.semaphores ??= [];
    result.semaphores.push(value);
  },
};

export const gate: ValueOptionSpec = {
  type: "string",
  flag: "--gate",
  value: "<id>",
  description:
    "Repo gate whose semaphores and minimum the lease takes from config",
  apply: (result, value) => {
    if (!value.trim()) throw new Error("--gate requires a gate id");
    result.gate = value.trim();
  },
};

export const scope: ValueOptionSpec = {
  type: "string",
  flag: "--scope",
  value: "<scope>",
  description:
    "Semaphore scope: machine, repo (for --repo), or explicit scope key",
  apply: (result, value) => {
    if (!value.trim()) throw new Error("--scope requires a scope name");
    result.scope = value.trim();
  },
};

export const waitMs: ValueOptionSpec = {
  type: "string",
  flag: "--wait-ms",
  value: "<ms>",
  description:
    "Maximum time to wait in the lease queue (ms; default: the gate's waitSec with --gate, else 3600000; exit 75 on timeout)",
  apply: (result, value) => {
    result.waitMs = parseNonNegative("--wait-ms", value);
  },
};

export const priority: ValueOptionSpec = {
  type: "string",
  flag: "--priority",
  value: "<n>",
  description:
    "Queue priority rank (lower served first; default FACTORY_LEASE_PRIORITY, else 0)",
  apply: (result, value) => {
    result.priority = parseFinite("--priority", value);
  },
};

export const minCores: ValueOptionSpec = {
  type: "string",
  flag: "--min-cores",
  value: "<n>",
  description: "Minimum free cores reserved by the lease",
  apply: (result, value) => {
    result.minCores = parseNonNegative("--min-cores", value);
  },
};

export const minMemoryMb: ValueOptionSpec = {
  type: "string",
  flag: "--min-memory-mb",
  value: "<n>",
  description: "Minimum free memory in MB reserved by the lease",
  apply: (result, value) => {
    result.minMemoryMb = parseNonNegative("--min-memory-mb", value);
  },
};

export const minCpuPercent: ValueOptionSpec = {
  type: "string",
  flag: "--min-cpu-percent",
  value: "<n>",
  description: "Minimum free overall CPU percent (0-100) reserved by the lease",
  apply: (result, value) => {
    const n = parseNonNegative("--min-cpu-percent", value);
    if (n > 100) {
      throw new Error(
        `--min-cpu-percent must be between 0 and 100, got "${value}"`,
      );
    }
    result.minCpuPercent = n;
  },
};

export const LEASE_OPTIONS: readonly ValueOptionSpec[] = [
  semaphore,
  gate,
  scope,
  waitMs,
  priority,
  minCores,
  minMemoryMb,
  minCpuPercent,
];
