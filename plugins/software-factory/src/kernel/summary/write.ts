/** Writing the iteration summary and backfilling older ones. */

import fs from "node:fs";
import { recordedBaseGates } from "../baseline.js";
import {
  DELIVERY_STATUS_REL,
  parseDeliveryStatus,
} from "../delivery-status.js";
import { derive } from "../derive.js";
import { writeEpicSummaries } from "../epic-summary.js";
import {
  DEFAULT_ROLE_BY_STEP,
  iterationMetrics,
  rolesByStep,
  steerLatency,
  writeMetrics,
} from "../metrics.js";
import type { IterationMetrics, SteerLatency } from "../metrics.js";
import {
  countOrigins,
  countSummons,
  readPlanDocuments,
} from "../origin-metrics.js";
import { loadPriceTable } from "../openrouter.js";
import { aliasEffortLevels } from "../pricing.js";
import type { ArtifactStore, KernelRuntime } from "../types.js";
import {
  summaryNamedRows,
  summaryRemarkFacts,
  summaryTaskFacts,
} from "./facts.js";
import { summaryHeadLines, summaryMetricsLines } from "./render.js";
import { baseGateLines, defaultStatus, distanceDebtLines } from "./tables.js";
import type { SummaryInput, SummaryRender, SummaryStatus } from "./types.js";

/** Writes the summary and its outbox notice, returning the summary path. */
async function writeSummaryFile(
  store: ArtifactStore,
  iteration: number,
  lines: string[],
): Promise<string> {
  const rel = store.iterations.rel(iteration, "summary.md");
  await store.iterations.write(iteration, "summary.md", lines.join("\n"));
  // The outbox notifies the owner; the summary itself has one copy above.
  await store.mailbox.write(
    "outbox",
    `iteration-${iteration}-summary.md`,
    `${rel}\n`,
  );
  return rel;
}

/** The iteration metrics and the mailbox's steer latency, read once. */
async function summaryComputed(
  store: ArtifactStore,
  input: SummaryInput,
  iteration: number,
  status: SummaryStatus,
): Promise<{ computed: IterationMetrics; steers: SteerLatency }> {
  const roleByStep = { ...DEFAULT_ROLE_BY_STEP, ...(input.roleByStep ?? {}) };
  // Park landings and spike kinds read the task files; the summary reports the
  // same facts the metrics write does.
  const tasks = await store.listTasks();
  const steers = await steerLatency(store, input.records);
  const computed = iterationMetrics(
    iteration,
    status,
    input.records,
    roleByStep,
    input.humanInterventions ?? 0,
    input.prices ?? {},
    input.priceIds,
    input.effortLevels,
    tasks,
  );
  return { computed, steers };
}

/**
 * The guaranteed remarkable: exactly one summary per iteration, written even
 * when the iteration crashed. Everything here is derived from records and
 * task files, so a recovery run produces the same facts.
 */
export async function writeIterationSummary(
  store: ArtifactStore,
  input: SummaryInput,
): Promise<string> {
  const { iteration } = input;
  const recs = input.records.filter((r) => r.iteration === iteration);
  const status = input.status ?? defaultStatus(input.decision);
  const iterationArchitect = recs
    .filter((r) => r.step === "architect" && r.outcome)
    .at(-1);
  // At goal done the summary carries the final decisions even when the done
  // iteration recorded no fresh architect turn (crash recovery, front stop).
  const architect =
    iterationArchitect ??
    (status === "goal-met" || input.decision === "done"
      ? input.records.filter((r) => r.step === "architect" && r.outcome).at(-1)
      : undefined);
  // Dispatch marks a drain from the USD brake with a `budget` cause; it is a
  // spend fact, so it gets its own metrics line instead of the boundary remark.
  const budgetStop =
    input.cause?.kind === "budget" ? input.cause.detail : undefined;
  const facts = summaryTaskFacts(recs, input.state, input.records);
  const origins = countOrigins(input.tasks ?? [], input.plans);
  const summons = countSummons(input.records);
  const remarks = await summaryRemarkFacts(
    store,
    input,
    architect,
    recs,
    budgetStop,
  );
  const { computed, steers } = await summaryComputed(
    store,
    input,
    iteration,
    status,
  );
  const deliveryMd = await store.readFile(DELIVERY_STATUS_REL);
  const delivery =
    deliveryMd === null ? undefined : parseDeliveryStatus(deliveryMd);
  const render: SummaryRender = {
    iteration,
    status,
    decision: input.decision,
    budgetStop,
    architect,
    delivery,
    facts,
    remarks,
    origins,
    summons,
    computed,
    steers,
    named: summaryNamedRows(computed),
    agentTurns: recs.filter((r) => r.actor === "agent" && r.endedAt).length,
    scriptTurns: recs.filter((r) => r.actor === "script" && r.endedAt).length,
    baseLines: baseGateLines(recordedBaseGates(input.records)),
    distanceDebt: distanceDebtLines(facts.open.length, iteration),
  };
  const lines = [...summaryHeadLines(render), ...summaryMetricsLines(render)];
  return await writeSummaryFile(store, iteration, lines);
}

/**
 * A killed launch leaves records without a summary. Backfill one per missing
 * iteration before the next boundary, so every iteration is reported exactly
 * once even across crash recovery.
 */
export async function backfillSummaries(runtime: KernelRuntime): Promise<void> {
  const highest = await runtime.store.records.maxIteration();
  let missing = false;
  for (let n = 1; n <= highest; n++) {
    if (!fs.existsSync(runtime.store.iterations.path(n, "summary.md"))) {
      missing = true;
      break;
    }
  }
  if (!missing) return;
  const records = await runtime.store.listRecords();
  const tasks = await runtime.store.listTasks();
  const plans = await readPlanDocuments(runtime.store);
  const state = derive(tasks, records, runtime.configs.process.flows, runtime);
  const status =
    state.goal === "done"
      ? "goal-met"
      : state.goal === "blocked"
        ? "blocked-by-user"
        : "stopped-with-debt";
  const roleByStep = rolesByStep(runtime.configs.process.flows);
  const prices = await loadPriceTable(runtime.priceSource);
  const priceIds = runtime.configs.run.priceIds;
  const effortLevels = aliasEffortLevels(runtime.configs.run);
  for (let n = 1; n <= state.iteration; n++) {
    if (await runtime.store.iterations.read(n, "summary.md")) continue;
    await writeIterationSummary(runtime.store, {
      iteration: n,
      state,
      records,
      tasks,
      plans,
      status,
      roleByStep,
      prices,
      priceIds,
      effortLevels,
    });
    await writeEpicSummaries(runtime.store, {
      iteration: n,
      state,
      records,
    });
    await writeMetrics(runtime.store, {
      iteration: n,
      status,
      records,
      state,
      roleByStep,
      prices,
      priceIds,
      effortLevels,
    });
  }
}
