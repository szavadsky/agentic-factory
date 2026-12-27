import {
  resolveAcpxCommand,
  resolveRawAgentBinary,
} from "../harness/acpx/command.js";
import { AcpxHarness } from "../harness/acpx/index.js";
import type { Harness } from "../harness/types.js";
import type { HarnessFactoryContext } from "../kernel/launch.js";
import type { HarnessConfig } from "../kernel/types.js";

/** The executable pre-flight must find for each configured harness. */
export function resolveHarnessBinaries(
  harnessConfigs: Record<string, HarnessConfig> = {},
): Record<string, string | undefined> {
  const binaries: Record<string, string | undefined> = {};
  for (const [id, entry] of Object.entries(harnessConfigs)) {
    if (!entry.acpx) continue;
    // A positional agent is served by the acpx dispatcher (bunx when acpx is
    // absent, which pre-flight can check); a raw route spawns its own binary
    // (same resolution as AcpxHarness).
    binaries[id] = entry.acpx.raw
      ? resolveRawAgentBinary(entry.acpx)
      : resolveAcpxCommand(entry.binary).binary;
  }
  return binaries;
}

/** Real adapters, all rooted in the launch's private session directory. */
export function createRealHarnesses(
  context: HarnessFactoryContext,
): Record<string, Harness> {
  const harnesses: Record<string, Harness> = {};
  for (const [id, entry] of Object.entries(context.harnesses ?? {})) {
    if (!entry.acpx) continue;
    harnesses[id] = new AcpxHarness({
      id,
      binary: entry.binary,
      sessionDir: context.sessionDir,
      recordsRoot: context.recordsRoot,
      retention: context.retention,
      acpx: entry.acpx,
      compactCommand: entry.compaction?.command,
      compactVerdict: entry.compaction?.verdict,
      config: entry.config,
      lspConfig: context.lsp?.config,
      options: entry.options,
      sandbox: context.sandbox,
    });
  }
  return harnesses;
}
