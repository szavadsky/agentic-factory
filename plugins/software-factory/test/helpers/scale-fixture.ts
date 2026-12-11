/**
 * Customer-scale synthetic goal state for view-size acceptance tests: one call
 * builds hundreds of tasks in mixed states and ~2700 recorded concerns in a
 * temp folder store, derives state with the real `derive`, applies
 * dispositions through the real funnel inputs (task `concerns:` folds, PM
 * stale-close holds, `debtClosed`), and renders every history-sensitive view
 * with the real renderers, returning byte sizes. No model runs.
 *
 * Concern lengths target the factory's own historic goal records, measured
 * over forwarded+debt+handled entries of 82 wt/v3 `context-data.json` views:
 * text n=2587 median 355 p95 714; evidence n=2293 median 121 p95 297 (`HISTORIC_CONCERN_LENGTHS`).
 *
 * `doubleHistory` appends closed history only (closed tasks, disposed or
 * merged-owner concerns, earlier iterations) after the base records; base
 * generation is identical between modes, so `openWork` deep-equals.
 *
 * Record files use the folder-store layout directly instead of `appendRecord`
 * (sealing ~1100 records takes ~5s/600; `listRecords`, `derive`, the funnel read the same files).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";
import { resolveRepoManifest } from "../../src/kernel/config/manifest.js";
import {
  type ContextPackInput,
  funnelSections,
  goalDebtRecords,
  openConcerns,
  PACK_SECTIONS,
  recordsForAudience,
  renderContextData,
  renderContextPack,
} from "../../src/kernel/context-pack.js";
import { loadConfigs } from "../../src/kernel/config.js";
import type { PackSection } from "../../src/kernel/context-pack/types.js";
import type { Hold } from "../../src/kernel/mailbox/types.js";
import { KERNEL_TURN_STEPS } from "../../src/kernel/outcome.js";
import { outcomeExampleVar } from "../../src/kernel/outcome-example.js";
import { kernelStepOutcomeSchema } from "../../src/kernel/outcome-schemas.js";
import { readPlanDocuments } from "../../src/kernel/origin-metrics.js";
import { lastGateRecord, planCheckVars } from "../../src/kernel/plan-check.js";
import {
  formatPlanDiff,
  formatPlanList,
  planBullets,
} from "../../src/kernel/plan-file.js";
import {
  unmarkedConcerns,
  unmarkedDebts,
  ownedDebts,
} from "../../src/kernel/pm.js";
import { NO_TURN_INPUTS } from "../../src/kernel/pm/ladder.js";
import { openConcernBrief, pmTurnVars } from "../../src/kernel/pm/prompts.js";
import {
  builtinPrompts,
  loadPrompts,
  type PromptLibrary,
} from "../../src/kernel/prompts.js";
import { buildStatus, renderStatus } from "../../src/kernel/status.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { writeIterationSummary } from "../../src/kernel/summary.js";
import { renderTaskFile } from "../../src/kernel/tasks.js";
import type {
  ArtifactStore,
  KernelRuntime,
  ManifestProject,
  State,
  StepRecord,
  TaskFile,
} from "../../src/kernel/types.js";
import {
  buildPlanText,
  bulletLine,
  generateScaleData,
} from "./scale-generate.js";
import { SCALE_EPICS, writeRecordFiles } from "./scale-model.js";

/** Historic goal-record concern lengths the fixture texts are sampled from. */
export const HISTORIC_CONCERN_LENGTHS = {
  textMedian: 355,
  textP95: 714,
  evidenceMedian: 121,
  evidenceP95: 297,
} as const;

export type ScaleViewKey =
  | "architectPackPreparer"
  | "architectPackFallback"
  | "epicPack"
  | "planCheckerPrompt"
  | "pmPrompt"
  | "status"
  | "summary"
  | "contextData"
  | "planBullets";

export interface ScaleFixtureOptions {
  /** Append closed history (closed tasks, disposed concerns, earlier iterations). */
  doubleHistory?: boolean;
  /** Sections the preparer pastes whole in the preparer-path pack; default none. */
  preparerSections?: readonly PackSection[];
  /** Distinct base concern identities before dispositions (default 1000); smaller pools leave fewer undisposed decide-now items. */
  distinctConcerns?: number;
}

export interface ScaleFixtureCounts {
  tasks: number;
  byStatus: Record<string, number>;
  records: number;
  recordedConcerns: number;
  distinctTexts: number;
  reRaises: number;
  exactRepeats: number;
  forwardLines: number;
  undisposedConcerns: number;
  undisposedTexts: number;
  openDebts: number;
  openTasks: number;
  openWithPlanBullets: number;
  parkedTasks: number;
  planCheckRecords: number;
  iterations: number;
  epics: string[];
  concernTextLengths: number[];
  evidenceLengths: number[];
  closedHistoryConcerns: number;
}

export interface ScaleOpenWork {
  tasks: string[];
  undisposedConcernIds: string[];
  undisposedTexts: string[];
  openDebtTexts: string[];
  parked: string[];
  planBulletSlugsForOpen: string[];
}

export interface ScaleFixture {
  dir: string;
  store: ArtifactStore;
  tasks: TaskFile[];
  records: StepRecord[];
  state: State;
  holds: Hold[];
  planText: string;
  epic: string;
  epicPlanText: string;
  manifest: { path: string; xml: string; projects: readonly ManifestProject[] };
  counts: ScaleFixtureCounts;
  openWork: ScaleOpenWork;
  texts: Record<ScaleViewKey, string>;
  bytes: Record<ScaleViewKey, number>;
  cleanup(): void;
}

const enc = new TextEncoder();

/** Renders a boundary prompt with real turn vars plus its outcome schema. */
function renderTurnPrompt(
  library: PromptLibrary,
  fragment: string,
  vars: Record<string, string>,
  step: "pm" | "plancheck",
): string {
  const filled: Record<string, string> = { ...vars };
  filled.outcome_schema = outcomeExampleVar(
    fragment,
    KERNEL_TURN_STEPS[step],
    kernelStepOutcomeSchema(step),
  );
  return library.render(fragment, filled);
}

/** Builds the scale fixture in a fresh temp store; see the file header. */
export async function buildScaleFixture(
  options: ScaleFixtureOptions = {},
): Promise<ScaleFixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scale-fixture-"));
  const goalDir = path.join(dir, "goal");
  const store = createFolderStore(goalDir, undefined, {});
  await store.ensureLayout();
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });

  try {
    const data = generateScaleData(
      options.doubleHistory ?? false,
      options.distinctConcerns ?? 1000,
    );
    const { records, state, tasks: allTasks, baseBuilt } = data;
    const planText = buildPlanText(baseBuilt);
    const epic = SCALE_EPICS[0]!;
    const epicPlanText =
      [
        `# Epic ${epic} plan`,
        "",
        ...baseBuilt
          .filter((b) => b.file.epic === epic && b.group !== "cancelled")
          .flatMap((b) => bulletLine(b.file)),
      ].join("\n") + "\n";
    await store.writeFile("plan.md", planText);
    await store.writeFile(`epics/${epic}.md`, epicPlanText);
    const tasksDir = path.join(goalDir, "tasks");
    fs.mkdirSync(tasksDir, { recursive: true });
    const taskBatchSize = 96;
    for (let i = 0; i < allTasks.length; i += taskBatchSize) {
      await Promise.all(
        allTasks
          .slice(i, i + taskBatchSize)
          .map((file) =>
            fs.promises.writeFile(
              path.join(tasksDir, `${file.slug}.md`),
              renderTaskFile(file),
            ),
          ),
      );
    }
    await writeRecordFiles(store, data.specs);
    await Promise.all(
      data.holds.map((hold) =>
        store.mailbox.write(
          "holds",
          `${hold.steer}.yaml`,
          yaml.stringify({
            slugs: hold.slugs,
            goal: hold.goal,
            closed: hold.closed,
            closedSeq: hold.closedSeq,
          }),
        ),
      ),
    );
    const manifestXml = `<manifest>
  <remote name="origin" fetch="https://example.invalid/scale-fixture.git" />
  <default revision="main" remote="origin" />
  <project name="goal" path="goal" primary="true" />
  <project name="svc-a" path="svc-a" />
  <project name="svc-b" path="svc-b" />
  <project name="docs" path="docs" />
</manifest>
`;
    const manifestPath = path.join(dir, "manifest.xml");
    fs.writeFileSync(manifestPath, manifestXml);
    for (const proj of ["svc-a", "svc-b", "docs"])
      fs.mkdirSync(path.join(dir, proj), { recursive: true });
    const manifest = resolveRepoManifest(manifestPath, {
      kind: "workspace",
      root: dir,
      configDir: path.join(dir, ".factory"),
    });

    const funnel = funnelSections({
      concernRecords: records,
      debtRecords: goalDebtRecords(records, allTasks, state.epics),
      tasks: allTasks,
      scope: { audience: { kind: "goal" }, holds: data.holds },
      planText,
    });
    const architectInput: ContextPackInput = {
      goal: "scale-fixture",
      iteration: state.iteration,
      intentPath: path.join(goalDir, "intent.md"),
      planPath: path.join(goalDir, "plan.md"),
      checkout: goalDir,
      integrationBranch: "factory/scale-fixture",
      headHash: "scalefixturehead0000000000000000000000000000",
      tasksDir: store.tasks.dir,
      dataPath: path.join(goalDir, "iterations/10/context-data.json"),
      tasks: allTasks,
      state,
      steers: [],
      setup: [],
      gates: [],
      forwarded: funnel.forwarded,
      debts: funnel.debts,
      handled: funnel.handled,
      planCheck: {
        iteration: 10,
        verdict: "architect",
        evidence: [
          {
            item: "scale-task-266",
            status: "missing",
            evidence: "synthetic evidence",
          },
        ],
      },
      fullSections: [],
    };
    const epicTasks = allTasks.filter((t) => t.epic === epic);
    const epicFunnel = funnelSections({
      concernRecords: records,
      debtRecords: recordsForAudience(records, allTasks, {
        kind: "epic",
        epic,
      }),
      tasks: epicTasks,
      scope: { audience: { kind: "epic", epic }, holds: data.holds },
      planText: epicPlanText,
    });
    const epicInput: ContextPackInput = {
      ...architectInput,
      epic,
      tasks: epicTasks,
      planPath: path.join(goalDir, `epics/${epic}.md`),
      forwarded: epicFunnel.forwarded,
      debts: epicFunnel.debts,
      handled: epicFunnel.handled,
      fullSections: PACK_SECTIONS,
    };
    const configs = loadConfigs(dir);
    const promptLibrary = loadPrompts(configs.process, dir, {
      aliases: configs.run.aliases,
      run: configs.run,
      repo: configs.repo,
      goalDir,
    });
    const runtime = {
      store,
      paths: { goalCheckout: goalDir, goalDir },
      configs: {
        process: configs.process,
        repo: configs.repo,
      },
    } as unknown as KernelRuntime;
    const plans = await readPlanDocuments(store);
    const judged = new Set(data.holds.map((hold) => hold.steer));
    /**
     * The PM prompt that carries decide-now concerns/debts, mirroring
     * `runStallPm` with no parks.
     */
    const pmVars = pmTurnVars(
      runtime,
      { iteration: state.iteration, state },
      {
        mode: "concerns",
        planList: formatPlanList(store.plans.existing()),
        planDiff: formatPlanDiff(
          [{ rel: "plan.md", text: planText }],
          [{ rel: "plan.md", text: planText }],
        ),
        tasks: allTasks,
        repair: "",
        ...NO_TURN_INPUTS,
        concerns: openConcernBrief(
          await unmarkedConcerns(runtime, records, allTasks, judged),
          await unmarkedDebts(runtime, records, allTasks, judged),
          await ownedDebts(runtime, records, allTasks),
        ),
      },
    );
    await writeIterationSummary(store, {
      iteration: state.iteration,
      state,
      records,
      tasks: allTasks,
      plans,
      status: "in-progress",
    });
    const summaryText =
      (await store.iterations.read(state.iteration, "summary.md")) ?? "";
    const bullets = planBullets(planText);
    const prompts = builtinPrompts();
    const texts: Record<ScaleViewKey, string> = {
      architectPackPreparer: renderContextPack(
        { ...architectInput, fullSections: options.preparerSections ?? [] },
        prompts,
      ),
      architectPackFallback: renderContextPack(
        { ...architectInput, fullSections: PACK_SECTIONS },
        prompts,
      ),
      epicPack: renderContextPack(epicInput, prompts),
      planCheckerPrompt: renderTurnPrompt(
        promptLibrary,
        "plan-checker",
        {
          ...planCheckVars(
            runtime,
            { iteration: state.iteration, state },
            store.plans.existing(),
            allTasks,
            lastGateRecord(records, store),
            records,
            data.holds,
          ),
          outcome_path: path.join(goalDir, "outcome.yaml"),
        },
        "plancheck",
      ),
      pmPrompt: renderTurnPrompt(
        promptLibrary,
        "pm",
        { ...pmVars, outcome_path: path.join(goalDir, "outcome.yaml") },
        "pm",
      ),
      status: renderStatus(
        buildStatus({
          goal: "scale-fixture",
          state,
          tasks: allTasks,
          records,
          plans,
          holds: data.holds,
          updatedAt: "2026-01-01T00:00:00.000Z",
        }),
      ),
      summary: summaryText,
      contextData: renderContextData(architectInput),
      planBullets: `${[...bullets.values()].map((b) => b.text).join("\n")}\n`,
    };
    const bytes = Object.fromEntries(
      Object.entries(texts).map(([key, text]) => [
        key,
        enc.encode(text).length,
      ]),
    ) as Record<ScaleViewKey, number>;

    const byStatus: Record<string, number> = {};
    const openRows: [string, string][] = [];
    const parked: string[] = [];
    for (const [slug, task] of Object.entries(state.tasks)) {
      byStatus[task.status] = (byStatus[task.status] ?? 0) + 1;
      if (
        task.status === "pending" ||
        task.status === "ready" ||
        task.status === "parked"
      )
        openRows.push([slug, task.status]);
      if (task.status === "parked") parked.push(slug);
    }
    const open = openConcerns(records, allTasks, data.holds);
    const undisposedTexts = new Set([
      ...open.map((c) => c.text),
      ...funnel.debts.map((d) => d.text),
    ]);
    const counts: ScaleFixtureCounts = {
      tasks: allTasks.length,
      byStatus,
      records: records.length,
      recordedConcerns: data.stats.recorded,
      distinctTexts: data.stats.distinct,
      reRaises: data.stats.reRaises,
      exactRepeats: data.stats.exactRepeats,
      forwardLines: data.specs.reduce(
        (sum, s) => sum + (s.outcome?.forward.length ?? 0),
        0,
      ),
      undisposedConcerns: open.length,
      undisposedTexts: undisposedTexts.size,
      openDebts: funnel.debts.length,
      openTasks: openRows.length,
      openWithPlanBullets: openRows.filter(([slug]) => bullets.has(slug))
        .length,
      parkedTasks: byStatus["parked"] ?? 0,
      planCheckRecords: data.specs.filter((s) => s.step === "plancheck").length,
      iterations: new Set(records.map((r) => r.iteration)).size,
      epics: [...SCALE_EPICS],
      concernTextLengths: data.stats.textLengths,
      evidenceLengths: data.stats.evidenceLengths,
      closedHistoryConcerns: data.stats.historyConcerns,
    };
    const openWork: ScaleOpenWork = {
      tasks: openRows.map(([slug, status]) => `${slug}:${status}`).sort(),
      undisposedConcernIds: open.map((c) => c.id).sort(),
      undisposedTexts: [...undisposedTexts].sort(),
      openDebtTexts: funnel.debts.map((d) => d.text).sort(),
      parked: parked.sort(),
      planBulletSlugsForOpen: openRows
        .map(([slug]) => slug)
        .filter((slug) => bullets.has(slug))
        .sort(),
    };
    return {
      dir,
      store,
      tasks: allTasks,
      records,
      state,
      holds: data.holds,
      planText,
      epic,
      epicPlanText,
      manifest: {
        path: manifestPath,
        xml: manifestXml,
        projects: manifest.projects,
      },
      counts,
      openWork,
      texts,
      bytes,
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
