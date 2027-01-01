/** The infra index entry the kernel adds to the pack the front wrote. */

import { gateConfigPointer, packGates, readInfra } from "../infra.js";
import type { KernelRuntime } from "../types.js";
import { sectionHeading } from "./append.js";
import { cappedSummary } from "./bounds.js";
import { contextDataRelPath, contextPackRelPath } from "./render.js";
import { summarizeInfra } from "./summaries.js";

/** Marks the kernel's appended section so a second pass never duplicates it. */
const ATTACH_MARKER = "<!-- factory-infra -->";

/**
 * Appends the infra index entry to the pack the front wrote, so the architect
 * reads which gates need action before its turn: one summary line and a pointer
 * into the iteration's data file, which this writes with the gate rows (the
 * script renders no data for a front-written pack). A goal with no infra
 * artifact keeps the front's pack untouched.
 */
export async function attachInfraToPack(
  runtime: KernelRuntime,
  iteration: number,
): Promise<void> {
  const report = readInfra(runtime.store.goalDir);
  // Nothing to add when the turn found no gates: the front's pack already
  // carries the configured commands in its prompt.
  if (!report || report.gates.length === 0) return;
  const packRel = contextPackRelPath(iteration);
  const pack = await runtime.store.readFile(packRel);
  if (pack === null || pack.includes(ATTACH_MARKER)) return;
  const { setup } = runtime.configs.repo;
  const gates = packGates(
    runtime.store.goalDir,
    runtime.configs.repo.gates,
    await runtime.store.listRecords(),
  );
  const dataRel = contextDataRelPath(iteration);
  const infra = { config: gateConfigPointer(runtime, gates), setup, gates };
  await runtime.store.iterations.write(
    iteration,
    "context-data.json",
    `${JSON.stringify({ infra }, null, 2)}\n`,
  );
  const section = [
    ATTACH_MARKER,
    sectionHeading("infra", runtime.prompts),
    `- ${cappedSummary(summarizeInfra({ setup, gates }))}`,
    `- full: ${runtime.store.pathOf({ area: "goal", rel: dataRel })} (#infra)`,
    "",
  ].join("\n");
  await runtime.store.writeFile(packRel, `${pack.trimEnd()}\n\n${section}`);
}
