/**
 * The boundary's first half: task/state init, the digest, steer partitioning
 * and the scripted pack. The tech-lead pass lives in `boundary-plan-check.ts`,
 * the architect turn in `boundary-architect.ts`, and the saga passes in
 * `boundary-saga.ts`; each phase either mutates the shared context or returns
 * the iteration's result.
 */
import fs from "node:fs";
import path from "node:path";
import { logger } from "../core/logger.js";
import { architectureReason } from "./architect-reason.js";
import {
  assessmentInput,
  expireSelfHolds,
  ownedPlanText,
  previousSummary,
  previousWaste,
  recordedPackHashes,
  spikeFindings,
  unavailableAliases,
} from "./boundary-context.js";
import { packGovernance } from "./boundary-pack-governance.js";
import { runSpikeSteer } from "./boundary-spike.js";
import { queueArchitectSteers } from "./boundary-steer-queue.js";
import type { BoundaryOptions, ConsultContext } from "./boundary-types.js";
import { makeCause } from "./cause.js";
import { releaseResolvedConcernHoldsAtBoundary } from "./concern-hold-release.js";
import { archiveReportRel, archiveTerminalTasks } from "./context-archive.js";
import {
  type ContextPackInput,
  contextDataRelPath,
  readyAging,
  renderContextData,
  renderContextPack,
} from "./context-pack.js";
import type { PackSection } from "./context-pack/types.js";
import {
  CONCERN_HISTORY_DIR,
  concernHistoryPack,
  writeConcernHistory,
} from "./concern-history.js";
import { deriveForRuntime } from "./runtime-derive.js";
import { writeLaunchDigest } from "./digest.js";
import { latestEpicSummaries } from "./epic-summary.js";
import { contextCodeMapFields } from "./ingestion.js";
import { runKeptLand } from "./integrate.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { carryIntentSteers, intentChanges } from "./intent.js";
import { hasStopFile } from "./launch-bounds.js";
import {
  answerFromStoredRoute,
  collectSteerRoutes,
  formatPmAnswers,
  type Hold,
  isBoundarySteer,
  readHolds,
  type Steer,
  scanInbox,
} from "./mailbox.js";
import {
  DEFAULT_WASTE_SPIKE_THRESHOLD,
  readWasteMetrics,
  wasteSpikeProposals,
} from "./metrics/recurring.js";
import { PACK_PREP_STEP, runPackPreparer } from "./pack-prep.js";
import { goalPlan } from "./plan-file.js";
import { runSteerPm, steerScopeGroups } from "./pm.js";
import { scriptMeta } from "./record.js";
import type { KernelRuntime } from "./types.js";
import { integrationHead } from "./worktree.js";

/** Loads the task/record state a consult starts from and the cross-task hooks. */
export async function prepareBoundary(
  runtime: KernelRuntime,
  opts: BoundaryOptions,
): Promise<ConsultContext> {
  let tasks = await runtime.store.listTasks();
  let records = await runtime.store.listRecords();
  let state = deriveForRuntime(runtime, tasks, records);
  const iteration = opts.iteration ?? state.iteration + 1;
  // R10: kept green branches land before the pack renders unless CI/CD is broken.
  if (!state.cicdConcern) {
    await runKeptLand(runtime, iteration);
    records = await runtime.store.listRecords();
    state = deriveForRuntime(runtime, tasks, records);
  }
  const archived = await archiveTerminalTasks(runtime.store, iteration);
  await runtime.store.writeFile(
    archiveReportRel(iteration),
    JSON.stringify(archived, null, 2),
  );
  if (archived.archived.length > 0) {
    tasks = await runtime.store.listTasks();
    state = deriveForRuntime(runtime, tasks, records);
  }
  await releaseResolvedConcernHoldsAtBoundary(runtime, { records, tasks });
  // A steer's hold must never gate the task its own route created.
  await expireSelfHolds(runtime, tasks, iteration);
  const plan = goalPlan(runtime.store.goalDir);
  const steers = (await runtime.store) ? await scanInbox(runtime.store) : [];
  return {
    runtime,
    opts,
    tasks,
    records,
    state,
    iteration,
    plan,
    steers,
    seenSteers: [],
    forArchitect: [],
    forEpicArchitect: new Map(),
    epicSteersAnswered: new Set(),
    pmAnswers: [],
    archiveReport: archived,
  };
}

/** After a plan-check pass the consult reads the records it wrote. */
export async function refreshAfterPlanCheck(
  context: ConsultContext,
): Promise<void> {
  context.records = await context.runtime.store.listRecords();
  context.state = deriveForRuntime(
    context.runtime,
    context.tasks,
    context.records,
  );
}

/** Steer ids an earlier boundary already put before the architect. */
function presentedSteers(records: ConsultContext["records"]): Set<string> {
  return new Set(
    records
      .filter((record) => record.step === "steer-presented" && record.slug)
      .map((record) => record.slug as string),
  );
}

/**
 * An idle-arriving steer has no committed route, so before the architect's
 * turn it takes the same PM steer-routing rung dispatch runs mid-iteration:
 * the PM may answer it, carry it into the intent, or route it to the
 * architect. `intent` and `architect` routes stay pending, so the pack below
 * still shows the steer; a route that fails leaves it for the architect.
 * Before the first plan there is no PM turn: the steer goes to the architect.
 *
 * A steer an earlier boundary already presented, an urgent steer, or a boundary
 * steer (`at: boundary` or asking to wait) is left for the architect: no PM turn.
 */
export async function routeUnroutedSteers(
  context: ConsultContext,
): Promise<void> {
  const routed = collectSteerRoutes(context.records);
  const presented = presentedSteers(context.records);
  const claim = context.steers.filter((s) => {
    const wait = s.urgent || isBoundarySteer(s);
    return !wait && !routed.has(s.id) && !presented.has(s.id);
  });
  if (claim.length === 0) return;
  await runBoundaryTurn(
    context.runtime,
    { iteration: context.iteration, step: "pm" },
    async () => {
      for (const group of steerScopeGroups(context.runtime, claim)) {
        if (hasStopFile(context.runtime)) break;
        await runSteerPm(context.runtime, {
          iteration: context.iteration,
          state: context.state,
          tasks: context.tasks,
          steers: group.steers,
          scope: group.scope,
          cwd: context.runtime.paths.goalCheckout,
        });
      }
      return undefined;
    },
  );
  // A routed task or spike writes files the pack and the architect must see.
  context.records = await context.runtime.store.listRecords();
  context.tasks = await context.runtime.store.listTasks();
  context.state = deriveForRuntime(
    context.runtime,
    context.tasks,
    context.records,
  );
}

export async function writeDigest(context: ConsultContext): Promise<void> {
  fs.mkdirSync(context.runtime.paths.sessionsDir, { recursive: true });
  const digestRel =
    (context.opts.digest ?? context.opts.relaunch) && context.records.length > 0
      ? await runBoundaryTurn(
          context.runtime,
          { iteration: context.iteration, step: "digest" },
          () =>
            writeLaunchDigest(
              context.runtime,
              context.iteration,
              context.records,
            ),
        )
      : null;
  context.digestPath = digestRel
    ? context.runtime.store.pathOf({ area: "goal", rel: digestRel })
    : undefined;
  context.packRel =
    context.opts.frontPack ??
    context.runtime.store.iterations.rel(context.iteration, "context-pack.md");
  context.seenSteers = context.steers.map((steer) => steer.id);
}

type SteerAction = "architect" | "handled" | "skip";

/** A PM-handled steer is answered here; only architect/unrouted ones are presented. */
async function steerAction(
  context: ConsultContext,
  routes: ReturnType<typeof collectSteerRoutes>,
  steer: Steer,
): Promise<SteerAction> {
  const { runtime } = context;
  const routed = routes.get(steer.id);
  if (routed?.route === "spike")
    return runSpikeSteer(
      context.runtime,
      context.tasks,
      context.state,
      context.records,
      steer,
    );
  if (routed?.route !== "task") return "architect";
  if (!routed.answer) return "architect";
  // A `task` steer still in the inbox is a crash between the PM's answer and
  // its mark-processed: answer it from the stored route now.
  await answerFromStoredRoute(runtime.store, steer, routed.answer);
  return "handled";
}

/**
 * Splits the inbox: answered steers leave it, architect/unrouted ones stay.
 * An intent steer is carried here only when the steer PM crashed before its
 * own carry landed; the pack still shows the architect the diff and the steer.
 */
export async function partitionSteers(context: ConsultContext): Promise<void> {
  const routes = collectSteerRoutes(context.records);
  // The steer PM carries an intent steer when it commits the route; this call
  // repairs a route whose turn crashed before its record landed. Either way
  // the pack below shows the architect the diff and the still-pending steer.
  context.infraStop =
    (await carryIntentSteers(context.runtime, {
      iteration: context.iteration,
      steers: context.steers,
      routes,
      records: context.records,
    })) ?? context.infraStop;
  context.records = await context.runtime.store.listRecords();
  context.intentChanges = intentChanges({
    records: context.records,
    steers: context.steers,
    routes,
  });
  const waiting: Steer[] = [];
  for (const steer of context.steers) {
    const action = await steerAction(context, routes, steer);
    if (action !== "architect") continue;
    waiting.push(steer);
  }
  queueArchitectSteers(context, waiting);
  // The top pack reads the goal's own steer answers; an epic's answer is its
  // architect's business, never the top's.
  const goalAnswers = new Map(
    [...routes].filter(
      ([, route]) => route.architect === undefined && route.epics === undefined,
    ),
  );
  context.pmAnswers = formatPmAnswers(goalAnswers);
}

/** Holds are advisory input; an unreadable file is logged, never fatal. */
async function readHoldsSafe(context: ConsultContext): Promise<Hold[]> {
  try {
    return (await readHolds(context.runtime.store)).holds;
  } catch (err) {
    logger.warn(
      `[factory] pending-steer holds unreadable: ${(err as Error).message}`,
    );
    return [];
  }
}

/** The pack input for one goal consult: every fact its templates render. */
async function packInput(context: ConsultContext): Promise<ContextPackInput> {
  const { runtime, iteration, state } = context;
  const holds = await readHoldsSafe(context);
  const concernHistory = concernHistoryPack(context.records, {
    tasks: context.tasks,
    holds,
    flows: runtime.configs.process.flows,
    audience: { kind: "goal" },
  });
  const aged = agedReady(context, holds);
  // A debt any active plan owns leaves the register, whichever architect wrote it.
  const planText = await ownedPlanText(runtime);
  const hashes = await recordedPackHashes(
    runtime.store,
    context.records,
    context.iteration,
  );
  return {
    goal: path.basename(runtime.paths.goalDir),
    iteration: context.iteration,
    intentPath: runtime.store.pathOf({ area: "goal", rel: "intent.md" }),
    planPath: context.plan.path,
    checkout: runtime.paths.goalCheckout,
    integrationBranch: runtime.paths.integrationBranch,
    headHash: await integrationHead(runtime),
    ...hashes,
    tasksDir: runtime.store.tasks.dir,
    previousSummary: await previousSummary(
      runtime.store,
      context.iteration - 1,
    ),
    previousWaste: await previousWaste(runtime.store, context.iteration - 1),
    ...(await assessmentInput(runtime.store, context.iteration)),
    dataPath: runtime.store.pathOf({
      area: "goal",
      rel: contextDataRelPath(context.iteration),
    }),
    spikeProposals: wasteSpikeProposals(
      await readWasteMetrics(runtime.store),
      runtime.configs.process.wasteSpikeThreshold ??
        DEFAULT_WASTE_SPIKE_THRESHOLD,
    ),
    digestPath: context.digestPath,
    tasks: context.tasks,
    state,
    epicSummaries: await latestEpicSummaries(runtime.store, iteration, state),
    spikeFindings: await spikeFindings(
      runtime.store,
      runtime.paths.repoRoot,
      context.records,
      context.tasks,
      runtime.configs.process.flows,
    ),
    ...(await contextCodeMapFields(runtime)),
    steers: context.forArchitect,
    holds,
    pmAnswers: context.pmAnswers,
    intentChanges: context.intentChanges,
    concernHistoryPath: runtime.store.pathOf({
      area: "goal",
      rel: CONCERN_HISTORY_DIR,
    }),
    concernHistory,
    ...(await packGovernance(context, planText, holds)),
    agedReady: aged,
  };
}

/** Ready tasks that started no turn in the segment just ended. */
function agedReady(
  context: ConsultContext,
  holds: Hold[],
): ReturnType<typeof readyAging> | undefined {
  if (context.iteration <= 1) return undefined;
  return readyAging({
    tasks: context.tasks,
    state: context.state,
    records: context.records,
    segment: context.iteration - 1,
    pendingSteers: context.steers.map((steer) => steer.id),
    holds,
    unavailableAliases: unavailableAliases(
      context.runtime,
      context.tasks,
      context.state,
      context.records,
    ),
  });
}

/**
 * Renders the pack: the script owns every render, each carried section
 * as a one-line index entry; a preparer only names which sections to
 * carry. When the preparer runs it starts from the written index of
 * every section, and carried concern IDs are recorded only from the
 * final written pack. A refresh after the bottom-up report pass skips
 * the preparer: its one turn already ran on the pre-report pack, and
 * the reports must reach the top architect before its turn, not spend
 * a second prep turn.
 */
export async function writePack(
  context: ConsultContext,
  opts: { prepare?: boolean } = {},
): Promise<void> {
  if (context.opts.frontPack) return;
  const { runtime } = context;
  const input = await packInput(context);
  await writeConcernHistory(runtime.store, {
    records: context.records,
    tasks: context.tasks,
    holds: input.holds ?? [],
    flows: runtime.configs.process.flows,
  });
  const dataRel = contextDataRelPath(context.iteration);
  await runtime.store.iterations.write(
    context.iteration,
    "context-data.json",
    renderContextData(input),
  );
  const runsPreparer = opts.prepare !== false && context.iteration > 1;
  if (runsPreparer) {
    // The preparer starts from the written index, so write that pack before
    // its turn; the final render below replaces it.
    await runtime.store.writeFile(
      context.packRel!,
      renderContextPack(input, context.runtime.prompts),
    );
  }
  // After the first iteration a cheap agent reads the written index and names
  // the sections to carry; the script renders either way. Every failure, an
  // outage included, records the fallback and renders every section.
  const preparer = runsPreparer
    ? await runBoundaryTurn(
        runtime,
        { iteration: context.iteration, step: PACK_PREP_STEP },
        () =>
          runPackPreparer(runtime, {
            reason: architectureReason(context),
            iteration: context.iteration,
            dataRel,
            packRel: context.packRel!,
          }),
      )
    : undefined;
  let packSections: PackSection[] | undefined;
  if (opts.prepare === false) {
    packSections = context.packSections;
  } else if (preparer && "sections" in preparer) {
    packSections = preparer.sections;
    context.packSections = preparer.sections;
  } else if (preparer && "failure" in preparer) {
    await recordPackFallback(context, preparer.failure);
  }
  let carried: string[] = [];
  const pack = renderContextPack(
    packSections === undefined ? input : { ...input, packSections },
    context.runtime.prompts,
    (ids) => {
      carried = ids;
    },
  );
  await runtime.store.writeFile(context.packRel!, pack);
  context.packShownConcerns = carried;
}

async function recordPackFallback(
  context: ConsultContext,
  failure: string,
): Promise<void> {
  await context.runtime.store.appendRecord(
    scriptMeta(context.iteration, "packprep-fallback"),
    {
      ok: false,
      launchKind: "glitch",
      cause: makeCause(
        "invalid-outcome",
        `pack preparer failed: ${failure}; the script render is this iteration's pack`,
      ),
    },
  );
}
