/**
 * The report timers of one launch, independent of its turns. The mechanical
 * report is written every `everyMinutes`, and sooner once trouble ends a
 * record and `troubleMinutes` have passed since the last one; the report
 * agent, when configured, takes its own turn on its own interval. Each timer
 * finishes one report before it waits for the next. A report's file name is
 * its time, so the schedule carries over to the next launch.
 */

import fs from "node:fs";
import path from "node:path";
import { logger } from "../../core/logger.js";
import { errorMessage } from "../../core/text.js";
import { runAgentTurn } from "../agent.js";
import { reportsConfigSchema } from "../config/reports-schema.js";
import { boundaryTarget } from "../flow-context.js";
import { launchSpend } from "../launch-bounds.js";
import { readCachedPriceTable } from "../openrouter.js";
import { KERNEL_TURN_STEPS } from "../outcome.js";
import { kernelStepOutcomeSchema } from "../outcome-schemas.js";
import { aliasEffortLevels } from "../pricing.js";
import { defaultSleep } from "../sleep.js";
import {
  buildStatus,
  gatherStatus,
  inFlightSlugs,
  statusSource,
} from "../status.js";
import type { StatusStop } from "../status-triage-types.js";
import type { KernelRuntime, StepRecord } from "../types.js";
import { deliverReport } from "./deliver.js";
import { parseReportFile, reportRel } from "./files.js";
import { renderReport, troubleEvents } from "./render.js";
import {
  type PeriodicReports,
  REPORT_STEP,
  REPORTS_DIR,
  type ReportKind,
} from "./types.js";

/** Longest wait between two looks at the records and the config. */
const MAX_POLL_MS = 60_000;

const MINUTE_MS = 60_000;

function configOf(runtime: KernelRuntime) {
  return reportsConfigSchema.parse(runtime.configs.run.reports ?? {});
}

/** The intervals in ms, re-read each time so a config reload applies. */
function intervals(runtime: KernelRuntime) {
  const config = configOf(runtime);
  return {
    every: config.everyMinutes * MINUTE_MS,
    trouble: config.troubleMinutes * MINUTE_MS,
    agent:
      config.agentEveryMinutes === undefined
        ? undefined
        : config.agentEveryMinutes * MINUTE_MS,
  };
}

/**
 * Where a schedule starts: the newest report of its kind, else the goal's
 * first record, so short relaunches cannot put a first report off for ever.
 */
async function scheduleStart(
  runtime: KernelRuntime,
  kind: ReportKind,
  launchStartedAt: number,
): Promise<number> {
  const names = await runtime.store.listDir(REPORTS_DIR);
  for (const name of names.reverse()) {
    const report = parseReportFile(name);
    if (report !== undefined && report.kind === kind) return report.at;
  }
  const records = await runtime.store.listRecords();
  return records.reduce(
    (first, record) => Math.min(first, Date.parse(record.startedAt)),
    launchStartedAt,
  );
}

function endedWithin(
  records: readonly StepRecord[],
  since: number,
  until: number,
): StepRecord[] {
  return records.filter((record) => {
    if (!record.endedAt) return false;
    const ended = Date.parse(record.endedAt);
    return ended > since && ended <= until;
  });
}

async function runReportAgent(
  runtime: KernelRuntime,
  rel: string,
  signal: AbortSignal,
): Promise<void> {
  const { store } = runtime;
  const outPath = store.pathOf({ area: "goal", rel });
  await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
  await runAgentTurn(runtime, {
    target: boundaryTarget(runtime, REPORT_STEP),
    cwd: runtime.paths.goalCheckout,
    meta: { iteration: 0, step: REPORT_STEP, round: 1 },
    vars: {
      status_path: store.pathOf({ area: "goal", rel: "status.json" }),
      reports_dir: store.pathOf({ area: "goal", rel: REPORTS_DIR }),
      plan_path: store.pathOf({ area: "goal", rel: "plan.md" }),
      tasks_dir: store.pathOf({ area: "tasks" }),
      report_out_path: outPath,
    },
    expectation: KERNEL_TURN_STEPS.report,
    outcomeSchema: kernelStepOutcomeSchema("report"),
    signal,
  });
  if (!signal.aborted && (await store.readFile(rel)) === null) {
    logger.warn(`[factory] the report agent wrote no report at ${outPath}`);
  }
}

/** Delivers one saved report; a failed push is logged and never removes the file. */
async function deliverSaved(
  runtime: KernelRuntime,
  kind: ReportKind,
  rel: string,
  at: number,
): Promise<void> {
  try {
    const target = configOf(runtime).push?.[kind];
    if (target === undefined) return;
    const body = await runtime.store.readFile(rel);
    if (body === null) return;
    await deliverReport(
      target,
      {
        kind,
        name: path.posix.basename(rel),
        rel,
        file: runtime.store.pathOf({ area: "goal", rel }),
        at: new Date(at).toISOString(),
        body,
      },
      { cwd: runtime.paths.goalDir },
    );
  } catch (err) {
    logger.warn(
      `[factory] report delivery failed (${kind}, ${rel}): ${errorMessage(err)}`,
    );
  }
}

export function startPeriodicReports(runtime: KernelRuntime): PeriodicReports {
  const abort = new AbortController();
  const now = () => (runtime.now ?? Date.now)();
  const launchStartedAt = runtime.launchStartedAt ?? now();
  let mechanicalAt: number | undefined;
  let agentAt: number | undefined;

  /** Writes the mechanical report when one is owed; `stop` marks the launch end. */
  async function mechanical(stop?: StatusStop): Promise<void> {
    const { every, trouble } = intervals(runtime);
    mechanicalAt ??= await scheduleStart(
      runtime,
      "mechanical",
      launchStartedAt,
    );
    const since = mechanicalAt;
    const until = now();
    const due = until - since >= every;
    // The launch end reports pending trouble at once: no timer is left to.
    if (!due && !stop && until - since < trouble) return;
    if (
      !due &&
      troubleEvents(
        endedWithin(await runtime.store.listRecords(), since, until),
      ).length === 0
    ) {
      return;
    }
    const source = statusSource(runtime);
    const input = await gatherStatus(source, stop);
    const window = endedWithin(input.records, since, until);
    const rel = reportRel(until);
    await runtime.store.writeFile(
      rel,
      renderReport({
        status: buildStatus(input),
        state: input.state,
        window,
        running: inFlightSlugs(input.records),
        since,
        until,
        trigger: stop ? "launch end" : due ? "schedule" : "trouble",
        troubles: troubleEvents(window),
        spendUsd: launchSpend(
          window,
          -1,
          readCachedPriceTable(source.priceSource),
          runtime.configs.run.priceIds,
          aliasEffortLevels(runtime.configs.run),
        ),
      }),
    );
    mechanicalAt = until;
    logger.info(
      `[factory] report written: ${runtime.store.pathOf({ area: "goal", rel })}`,
    );
    await deliverSaved(runtime, "mechanical", rel, until);
  }

  async function agent(): Promise<void> {
    const { agent: every } = intervals(runtime);
    if (every === undefined || runtime.signals?.shouldStop()) return;
    agentAt ??= await scheduleStart(runtime, "agent", launchStartedAt);
    const until = now();
    if (until - agentAt < every) return;
    // Set before the turn: a failed one waits a whole interval like any other.
    agentAt = until;
    const rel = reportRel(until, "agent");
    await runReportAgent(runtime, rel, abort.signal);
    if (!abort.signal.aborted) {
      await deliverSaved(runtime, "agent", rel, until);
    }
  }

  /** A report is observability: a failed one is logged and the launch goes on. */
  async function attempt(report: () => Promise<void>): Promise<void> {
    try {
      await report();
    } catch (err) {
      logger.warn(`[factory] periodic report failed: ${errorMessage(err)}`);
    }
  }

  async function repeat(
    report: () => Promise<void>,
    wait: () => number,
  ): Promise<void> {
    for (;;) {
      await defaultSleep(wait(), { signal: abort.signal });
      if (abort.signal.aborted) return;
      await attempt(report);
    }
  }

  /** The wait before the next look: up to the next due report, and no longer than `cap`. */
  function pause(dueAt: number | undefined, cap: number): number {
    const dueIn = dueAt === undefined ? 0 : dueAt - now();
    return dueIn > 0 ? Math.min(dueIn, cap) : cap;
  }

  const timers = Promise.all([
    repeat(mechanical, () => {
      const { every, trouble } = intervals(runtime);
      return pause(
        mechanicalAt === undefined ? undefined : mechanicalAt + every,
        Math.min(MAX_POLL_MS, every, trouble),
      );
    }),
    repeat(agent, () => {
      const { agent: every } = intervals(runtime);
      return every === undefined
        ? MAX_POLL_MS
        : pause(
            agentAt === undefined ? undefined : agentAt + every,
            Math.min(MAX_POLL_MS, every),
          );
    }),
  ]);

  async function halt(): Promise<void> {
    abort.abort();
    await timers;
  }

  return {
    async close(stop) {
      await halt();
      await attempt(() => mechanical(stop));
    },
    stop: halt,
  };
}
