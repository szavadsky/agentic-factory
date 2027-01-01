/**
 * The infra turn's artifact: the gate commands the kernel runs, and the status
 * the turn observed for each. Repo-config gates always win; discovery fills in
 * only when the repo configured none.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { gateTierSchema } from "./config/repo-schema.js";
import { parseRecord } from "./findings.js";
import {
  infraGateSchema,
  infraIncidentSchema,
  type InfraReport,
  type PackGate,
} from "./infra-types.js";
import { gateTimings } from "./gate-walls.js";
import { formatHostSlowdown } from "./gate-timing.js";
import type { GateConfig, KernelRuntime, StepRecord } from "./types.js";

/** Goal-relative path of the infra turn's output. */
export const INFRA_FILE = "infra.yaml";

/** The infra turn's output shape; `factory schemas` exports it for editors. */
export const infraSchema = z
  .object({
    gates: z.array(infraGateSchema),
    incident: infraIncidentSchema.optional(),
  })
  .strict()
  .refine(
    (report) =>
      new Set(report.gates.map((gate) => gate.name)).size ===
      report.gates.length,
    "gate names must not repeat",
  );

export type {
  InfraReport,
  PackGate,
} from "./infra-types.js";

/** An infra artifact that does not parse as `infra.yaml`; the path names it. */
export class InfraError extends Error {}

export function infraPath(goalDir: string): string {
  return path.join(goalDir, INFRA_FILE);
}

/** Raw contents of `infra.yaml`, or `"none"` when absent. */
export function readInfraRaw(goalDir: string): string {
  const file = infraPath(goalDir);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trimEnd() : "none";
}

/** The infra turn's report, or undefined when it wrote none. */
export function readInfra(goalDir: string): InfraReport | undefined {
  const file = infraPath(goalDir);
  if (!fs.existsSync(file)) return undefined;
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    throw new InfraError(`${file}: not valid YAML: ${(err as Error).message}`);
  }
  const parsed = parseRecord(text, infraSchema, {
    empty: {},
    prepare: migrateLegacySpeed,
    firstIssueOnly: true,
  });
  if (!parsed.ok) {
    throw new InfraError(
      parsed.kind === "yaml"
        ? `${file}: not valid YAML: ${parsed.message}`
        : `${file}: ${parsed.findings.join("; ")}`,
    );
  }
  return parsed.data;
}

/**
 * Goals started before `tier` hold `speed` in their `infra.yaml` and never
 * rerun infra: rename it before the strict parse. A gate holding both keeps
 * its `tier` and the strict parse rejects the stray `speed`.
 */
export function migrateLegacySpeed(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const gates = (raw as { gates?: unknown }).gates;
  if (!Array.isArray(gates)) return raw;
  return {
    ...raw,
    gates: gates.map((gate: unknown) => {
      if (typeof gate !== "object" || gate === null) return gate;
      if (!("speed" in gate) || "tier" in gate) return gate;
      const { speed, ...rest } = gate as { speed: unknown };
      return { ...rest, tier: speed };
    }),
  };
}

/** The tiers a discovered gate may name, as the infra prompt lists them. */
export function gateTiersText(): string {
  return gateTierSchema.options.join(" | ");
}

/** The gates a discovered report supplies, as the kernel runs them. */
function discoveredGates(report: InfraReport): GateConfig[] {
  return report.gates.map((gate) => ({
    id: gate.name,
    command: gate.command,
    tier: gate.tier,
  }));
}

/**
 * The gates the kernel runs: repo-config gates when any are configured, else
 * the infra turn's discovery. A configured gate is never replaced by a
 * discovered one.
 */
export function resolveGates(
  goalDir: string,
  configured: readonly GateConfig[],
  advisory?: ReadonlySet<string>,
): readonly GateConfig[] {
  let gates: readonly GateConfig[] = configured;
  if (gates.length === 0) {
    const report = readInfra(goalDir);
    gates = report ? discoveredGates(report) : [];
  }
  if (!advisory || advisory.size === 0) return gates;
  return gates.map((gate) =>
    advisory.has(gate.id) && gate.advisory !== true
      ? { ...gate, advisory: true }
      : gate,
  );
}

/**
 * Why this launch must stop for having no gate, or undefined when it may run.
 * A gate configured in the repo or discovered by the infra step counts; the
 * repo layer's `requireGates: false` is the only way to run none.
 */
export function missingGateCause(runtime: KernelRuntime): string | undefined {
  if (runtime.configs.repo.requireGates === false) return undefined;
  const gates = resolveGates(runtime.store.goalDir, runtime.configs.repo.gates);
  if (gates.length > 0) return undefined;
  return "no gate: .factory/repo.yaml configures none and the infra step discovered none; declare a gate or set requireGates: false";
}

/**
 * The configured and discovered gates with the observed status merged in and,
 * from `records`, each gate's last recorded timings.
 */
export function packGates(
  goalDir: string,
  configured: readonly GateConfig[],
  records: readonly StepRecord[] = [],
): PackGate[] {
  const report = readInfra(goalDir);
  const observed = new Map(
    (report?.gates ?? []).map((gate) => [gate.name, gate]),
  );
  const source = configured.length > 0 ? "configured" : "discovered";
  const gates =
    source === "configured"
      ? configured
      : discoveredGates(report ?? { gates: [] });
  const timings = gateTimings(records);
  return gates.map((gate) => {
    const status = observed.get(gate.id);
    const timing = timings.get(gate.id);
    return {
      id: gate.id,
      command: gate.command,
      source,
      ...(timing
        ? {
            wallMs: timing.wallMs,
            waitMs: timing.waitMs,
            ...(timing.hostSlowdown !== undefined
              ? { hostSlowdown: timing.hostSlowdown }
              : {}),
          }
        : {}),
      tier: gate.tier ?? "fast",
      ...(status
        ? {
            status: status.status,
            ...(status.flaky !== undefined ? { flaky: status.flaky } : {}),
            ...(status.notes !== undefined ? { notes: status.notes } : {}),
          }
        : {}),
    };
  });
}

/** The observed status facts of one gate, in the order prompts read them. */
function statusFacts(gate: PackGate): string[] {
  return [gate.status, gate.tier, gate.flaky ? "flaky" : undefined].filter(
    (fact): fact is string => fact !== undefined,
  );
}

/**
 * The gate list a prompt carries: one `- id: command` line per gate, with the
 * infra turn's status appended when it reported one. When `tier` is given,
 * only gates of that tier are listed. `none` when empty.
 */
export function gateCommandsText(
  goalDir: string,
  configured: readonly GateConfig[],
  tier?: PackGate["tier"],
): string {
  return (
    packGates(goalDir, configured)
      .filter((gate) => tier === undefined || gate.tier === tier)
      .map((gate) => {
        const facts = statusFacts(gate);
        return `- ${gate.id}: ${gate.command}${
          facts.length > 0 ? ` — ${facts.join(", ")}` : ""
        }`;
      })
      .join("\n") || "none"
  );
}

/**
 * The pack's `## Infra` section: the config pointer when given, setup, then
 * each resolved gate with the status facts the infra turn observed and its timings.
 */
export function renderInfraSection(
  setup: readonly string[],
  gates: readonly PackGate[],
  pointer?: string,
): string {
  const lines = [
    "## Infra",
    ...(pointer !== undefined ? [`- config: ${pointer}`] : []),
    `- setup: ${setup.length ? `${setup.length} commands` : "none"}`,
  ];
  for (const gate of gates) {
    const facts = statusFacts(gate);
    const { wallMs, waitMs, hostSlowdown } = gate;
    lines.push(
      `- gate ${gate.id}: ${facts.join(", ")}${
        wallMs !== undefined
          ? ` — wall ${(wallMs / 1000).toFixed(1)}s run, wait ${((waitMs ?? 0) / 1000).toFixed(1)}s, host ${formatHostSlowdown(hostSlowdown)}`
          : ""
      }`,
    );
  }
  return lines.join("\n");
}

/**
 * The config pointer the infra section names: the repo config, plus the infra
 * artifact when a gate came from discovery rather than configuration.
 */
export function gateConfigPointer(
  runtime: KernelRuntime,
  gates: readonly PackGate[],
): string {
  const base =
    runtime.configs.files?.repo ??
    path.join(runtime.paths.goalCheckout, ".factory", "repo.yaml");
  if (!gates.some((gate) => gate.source === "discovered")) return base;
  return `${base}; discovered: ${infraPath(runtime.store.goalDir)}`;
}

/** Marks the kernel's appended section so a second pass never duplicates it. */
const ATTACH_MARKER = "<!-- factory-infra -->";

/**
 * Appends the infra report to the pack the front wrote, so the architect reads
 * the gates and their status before its turn. A goal with no infra artifact
 * keeps the front's pack untouched.
 */
export async function attachInfraToPack(
  runtime: KernelRuntime,
  packPath: string,
): Promise<void> {
  if (!fs.existsSync(packPath)) return;
  const report = readInfra(runtime.store.goalDir);
  // Nothing to add when the turn found no gates: the front's pack already
  // carries the configured commands in its prompt.
  if (!report || report.gates.length === 0) return;
  const rel = path.relative(runtime.store.goalDir, packPath);
  const pack = await runtime.store.readFile(rel);
  if (pack === null || pack.includes(ATTACH_MARKER)) return;
  const records = await runtime.store.listRecords();
  const gates = packGates(
    runtime.store.goalDir,
    runtime.configs.repo.gates,
    records,
  );
  const section = [
    ATTACH_MARKER,
    renderInfraSection(
      runtime.configs.repo.setup,
      gates,
      gateConfigPointer(runtime, gates),
    ),
    "",
  ].join("\n");
  await runtime.store.writeFile(rel, `${pack.trimEnd()}\n\n${section}`);
}
