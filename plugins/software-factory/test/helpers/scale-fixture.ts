/**
 * Customer-scale synthetic goal state for view-size acceptance tests: one call
 * builds hundreds of tasks in mixed states and ~2700 recorded concerns in a
 * temp folder store, derives state with the real `derive`, applies
 * dispositions through the real funnel inputs (task `concerns:` folds, PM
 * stale-close holds, `debtClosed`), and renders every history-sensitive view
 * with the real renderers, returning byte sizes. No model runs.
 *
 * Concern lengths target the factory's own historic goal records (82 wt/v3
 * `context-data.json` views): text median 355 p95 714; evidence median 121
 * p95 297 (`HISTORIC_CONCERN_LENGTHS`). Record files use the folder-store
 * layout directly, not `appendRecord` (sealing ~1100 records takes ~5s/600).
 *
 * `doubleHistory` appends closed history only (closed tasks, disposed
 * concerns, earlier iterations) after the base records; `openWork` deep-equals.
 *
 * Views cache on first access; packs render every section full by default
 * (worst-case preparer) and `doubledPackTexts` re-renders the architect-full
 * and epic packs from doubled-closed-history data.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";
import { loadConfigs } from "../../src/kernel/config.js";
import { resolveRepoManifest } from "../../src/kernel/config/manifest.js";
import {
  openConcerns,
  PACK_SECTIONS,
  renderContextData,
  renderContextPack,
} from "../../src/kernel/context-pack.js";
import type { PackSection } from "../../src/kernel/context-pack/types.js";
import type { Hold } from "../../src/kernel/mailbox/types.js";
import { readPlanDocuments } from "../../src/kernel/origin-metrics.js";
import { KERNEL_TURN_STEPS } from "../../src/kernel/outcome.js";
import { outcomeExampleVar } from "../../src/kernel/outcome-example.js";
import { kernelStepOutcomeSchema } from "../../src/kernel/outcome-schemas.js";
import { lastGateRecord, planCheckVars } from "../../src/kernel/plan-check.js";
import {
  formatPlanDiff,
  formatPlanList,
  planBullets,
} from "../../src/kernel/plan-file.js";
import { NO_TURN_INPUTS } from "../../src/kernel/pm/ladder.js";
import { openConcernBrief, pmTurnVars } from "../../src/kernel/pm/prompts.js";
import { concernTurnBatch, ownedDebts } from "../../src/kernel/pm/holds.js";
import {
  unmarkedConcerns,
  unmarkedDebts,
} from "../../src/kernel/pm/routes/stall.js";
import { deriveConcerns } from "../../src/kernel/concern-dispositions.js";
import type { PromptLibrary } from "../../src/kernel/prompts.js";
import { builtinPrompts, loadPrompts } from "../../src/kernel/prompts.js";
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
import {
  checkoutCodeMap,
  doubledPackTexts as renderDoubledPackTexts,
  scalePackInputs,
} from "./scale-packs.js";

/** Historic goal-record concern lengths the fixture texts are sampled from. */
export const HISTORIC_CONCERN_LENGTHS = {
  textMedian: 355,
  textP95: 714,
  evidenceMedian: 121,
  evidenceP95: 297,
} as const;

export const VIEW_KEYS = [
  "architectPackPreparer",
  "architectPackFallback",
  "epicPack",
  "planCheckerPrompt",
  "pmPrompt",
  "status",
  "summary",
  "contextData",
  "planBullets",
] as const;

export type ScaleViewKey = (typeof VIEW_KEYS)[number];

export interface ScaleFixtureOptions {
  /** Append closed history (closed tasks, disposed concerns, earlier iterations). */
  doubleHistory?: boolean;
  /** Sections the preparer pastes whole in the preparer-path pack; default every section (`PACK_SECTIONS`: the worst-case preparer). */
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
  /** Rendered on first access and cached; see the file header. */
  texts: Record<ScaleViewKey, string>;
  bytes: Record<ScaleViewKey, number>;
  /** Packs re-rendered in this run from doubled-closed-history data under identical temp paths; when built with `doubleHistory` they equal the `texts` packs. Computed on first access, so consumers that never read it never pay the doubled generation + funnel. */
  doubledPackTexts: { architectPackPreparer: string; epicPack: string };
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
  return library.render(fragment, {
    ...vars,
    outcome_schema: outcomeExampleVar(
      fragment,
      KERNEL_TURN_STEPS[step],
      kernelStepOutcomeSchema(step),
    ),
  });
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
    const epicPlanText = `${[
      `# Epic ${epic} plan`,
      "",
      ...baseBuilt
        .filter((b) => b.file.epic === epic && b.group !== "cancelled")
        .flatMap((b) => bulletLine(b.file)),
    ].join("\n")}\n`;
    await store.writeFile("plan.md", planText);
    await store.writeFile(`epics/${epic}.md`, epicPlanText);
    const tasksDir = path.join(goalDir, "tasks");
    fs.mkdirSync(tasksDir, { recursive: true });
    for (let i = 0; i < allTasks.length; i += 96) {
      await Promise.all(
        allTasks
          .slice(i, i + 96)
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

    const { codeMap, scope } = checkoutCodeMap(goalDir);
    const packDeps = {
      goalDir,
      tasksDir: store.tasks.dir,
      planText,
      epicPlanText,
      epic,
      codeMap,
      scope,
    };
    const { funnel, architectInput, epicInput } = scalePackInputs(packDeps, {
      records,
      tasks: allTasks,
      state,
      holds: data.holds,
    });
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
      configs: { process: configs.process, repo: configs.repo },
    } as unknown as KernelRuntime;
    const plans = await readPlanDocuments(store);
    const judged = new Set(data.holds.map((hold) => hold.steer));
    // The PM prompt carrying decide-now concerns/debts, mirroring `runStallPm` with no parks.
    const concernBatch = concernTurnBatch(
      await unmarkedConcerns(runtime, records, allTasks, judged),
      await unmarkedDebts(runtime, records, allTasks, judged),
      await ownedDebts(runtime, records, allTasks),
      deriveConcerns(records).concerns,
      state,
    );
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
          concernBatch.concerns,
          concernBatch.debts,
          concernBatch.owned,
          concernBatch.remainder,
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
    const outcomePath = path.join(goalDir, "outcome.yaml");
    const cache = new Map<ScaleViewKey, string>();
    const render = (key: ScaleViewKey): string => {
      switch (key) {
        case "architectPackPreparer":
          return renderContextPack(
            {
              ...architectInput,
              fullSections: options.preparerSections ?? PACK_SECTIONS,
            },
            prompts,
          );
        case "architectPackFallback":
          return renderContextPack(
            { ...architectInput, fullSections: [] },
            prompts,
          );
        case "epicPack":
          return renderContextPack(epicInput, prompts);
        case "planCheckerPrompt":
          return renderTurnPrompt(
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
              outcome_path: outcomePath,
            },
            "plancheck",
          );
        case "pmPrompt":
          return renderTurnPrompt(
            promptLibrary,
            "pm",
            { ...pmVars, outcome_path: outcomePath },
            "pm",
          );
        case "status":
          return renderStatus(
            buildStatus({
              goal: "scale-fixture",
              state,
              tasks: allTasks,
              records,
              plans,
              holds: data.holds,
              updatedAt: "2026-01-01T00:00:00.000Z",
            }),
          );
        case "summary":
          return summaryText;
        case "contextData":
          return renderContextData(architectInput);
        case "planBullets":
          return `${[...bullets.values()].map((b) => b.text).join("\n")}\n`;
      }
    };
    const view = (key: ScaleViewKey): string => {
      const cached = cache.get(key) ?? render(key);
      cache.set(key, cached);
      return cached;
    };
    const texts = {} as Record<ScaleViewKey, string>;
    const bytes = {} as Record<ScaleViewKey, number>;
    for (const key of VIEW_KEYS) {
      Object.defineProperty(texts, key, {
        enumerable: true,
        get: () => view(key),
      });
      Object.defineProperty(bytes, key, {
        enumerable: true,
        get: () => enc.encode(view(key)).length,
      });
    }

    let doubledPackTextsCache:
      | { architectPackPreparer: string; epicPack: string }
      | undefined;
    const doubledPackTextsOf = () => {
      doubledPackTextsCache ??= renderDoubledPackTexts(
        packDeps,
        { architectInput, epicInput },
        {
          doubleHistory: options.doubleHistory ?? false,
          distinctConcerns: options.distinctConcerns ?? 1000,
          preparerSections: options.preparerSections,
          prompts,
        },
      );
      return doubledPackTextsCache;
    };

    const byStatus: Record<string, number> = {};
    const openRows: [string, string][] = [];
    const parked: string[] = [];
    for (const [slug, task] of Object.entries(state.tasks)) {
      byStatus[task.status] = (byStatus[task.status] ?? 0) + 1;
      if (["pending", "ready", "parked"].includes(task.status))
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
      openWork: {
        tasks: openRows.map(([slug, status]) => `${slug}:${status}`).sort(),
        undisposedConcernIds: open.map((c) => c.id).sort(),
        undisposedTexts: [...undisposedTexts].sort(),
        openDebtTexts: funnel.debts.map((d) => d.text).sort(),
        parked: parked.sort(),
      },
      texts,
      bytes,
      get doubledPackTexts() {
        return doubledPackTextsOf();
      },
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
