import os from "node:os";
import path from "node:path";
import { runProcess } from "../core/proc.js";
import { logger } from "../core/logger.js";
import { hostOs, type SandboxCommand } from "../core/os/index.js";
import {
  resolveAcpxCommand,
  resolveRawAgentBinary,
} from "../harness/acpx/command.js";
import { AcpxHarness } from "../harness/acpx/index.js";
import { OmpHarness } from "../harness/omp/index.js";
import { OMP_ID } from "../harness/omp/types.js";
import type { Harness } from "../harness/types.js";
import type { HarnessFactoryContext } from "../kernel/launch.js";
import type { ModelCatalog } from "../kernel/preflight.js";
import type { HarnessConfig } from "../kernel/types.js";

export function resolveHarnessBinaries(
  harnessConfigs: Record<string, HarnessConfig> = {},
): Record<string, string | undefined> {
  const binaries: Record<string, string | undefined> = {
    [OMP_ID]: harnessConfigs[OMP_ID]?.binary ?? Bun.which("omp") ?? undefined,
  };
  for (const [id, entry] of Object.entries(harnessConfigs)) {
    if (!entry.acpx) continue;
    // A positional agent is served by the acpx dispatcher (bunx when acpx is
    // absent, which pre-flight can check); a raw route spawns its own binary
    // (same resolution as AcpxHarness).
    binaries[id] = entry.acpx.raw
      ? resolveRawAgentBinary(entry.acpx.agent)
      : resolveAcpxCommand(entry.binary).binary;
  }
  return binaries;
}

/** Real adapters, all rooted in the launch's private session directory. */
export function createRealHarnesses(
  context: HarnessFactoryContext,
): Record<string, Harness> {
  const harnesses: Record<string, Harness> = {
    [OMP_ID]: new OmpHarness({
      sessionDir: context.sessionDir,
      recordsRoot: context.recordsRoot,
      subagentModel: context.scouts,
      retention: context.retention,
      binary: context.harnesses?.[OMP_ID]?.binary,
      lspConfig: context.lsp?.config,
      options: context.harnesses?.[OMP_ID]?.options,
      sandbox: context.sandbox,
    }),
  };
  for (const [id, entry] of Object.entries(context.harnesses ?? {})) {
    if (!entry.acpx) continue;
    harnesses[id] = new AcpxHarness({
      id,
      binary: entry.binary,
      sessionDir: context.sessionDir,
      recordsRoot: context.recordsRoot,
      retention: context.retention,
      acpx: entry.acpx,
      ...(entry.compaction?.command !== undefined
        ? { compactCommand: entry.compaction.command }
        : {}),
      options: entry.options,
      sandbox: context.sandbox,
    });
  }
  return harnesses;
}

const MODEL_TIMEOUT_SEC = 120;

/** The selectors one catalog page names: selector, provider/id, bare id. */
function modelSelectors(
  rows: { provider?: string; id?: string; selector?: string }[] | undefined,
): Set<string> {
  const models = new Set<string>();
  for (const row of rows ?? []) {
    if (row.selector) models.add(row.selector);
    if (row.provider && row.id) models.add(`${row.provider}/${row.id}`);
    if (row.id) models.add(row.id);
  }
  return models;
}

async function ompModels(
  binary: string,
  sandbox?: SandboxCommand,
  recordsRoot?: string,
): Promise<Set<string>> {
  const attempt = async (): Promise<Set<string>> => {
    const res = await runProcess({
      cmd: [binary, "models", "--json"],
      cwd: process.cwd(),
      sandbox: sandbox
        ? hostOs().turnSandbox(sandbox, {
            cwd: process.cwd(),
            outcomeDir: "",
            sessionDir: "",
            records: { root: recordsRoot ?? "", grant: false },
            extraRw: hostOs().ensureSandboxDirs([
              path.join(os.homedir(), ".omp"),
            ]),
          })
        : undefined,
      timeoutSec: MODEL_TIMEOUT_SEC,
      maxOutputBytes: 4 * 1024 * 1024,
    });
    if (res.code !== 0 || res.cleanupUnresolved) {
      const why = res.timedOut ? "timed out" : `exit ${res.code}`;
      throw new Error(
        `omp models --json failed (${why}): ${res.stderr.slice(0, 500)}${res.cleanupUnresolved ? `; ${res.cleanupUnresolved}` : ""}`,
      );
    }
    const parsed = JSON.parse(res.stdout) as {
      models?: { provider?: string; id?: string; selector?: string }[];
    };
    return modelSelectors(parsed.models);
  };
  try {
    return await attempt();
  } catch (err) {
    // A saturated host stretches this ~20s catalog past its timeout;
    // one retry keeps host noise from refusing the launch.
    logger.warn(
      `[factory] omp models probe failed, retrying once: ${err instanceof Error ? err.message : String(err)}`,
    );
    return await attempt();
  }
}

/** Real model lists, cached per process; used only by pre-flight. */
export function createRealModelCatalog(
  binaries: Record<string, string | undefined> = resolveHarnessBinaries(),
  sandbox?: SandboxCommand,
  recordsRoot?: string,
): ModelCatalog {
  const cache = new Map<string, Promise<Set<string>>>();
  const models = (harness: string): Promise<Set<string>> => {
    let pending = cache.get(harness);
    if (pending) return pending;
    const binary = binaries[harness];
    if (!binary)
      return Promise.reject(
        new Error(`harness "${harness}" binary is not available`),
      );
    pending = ompModels(binary, sandbox, recordsRoot);
    cache.set(harness, pending);
    pending.catch(() => cache.delete(harness));
    return pending;
  };
  return async (harness, model) => {
    return (await models(harness)).has(model);
  };
}
