/**
 * Pack inputs for the scale fixture: the synthetic checkout code map + scope
 * and the goal/epic `ContextPackInput`s, built exactly as production builds
 * them (`boundary-consult`'s epic input passes every task to the funnel, so
 * other epics' folds still dispose their concerns). Split out of
 * `scale-fixture.ts` for the file-size gate.
 */

import fs from "node:fs";
import path from "node:path";
import {
  type ContextPackInput,
  funnelSections,
  goalDebtRecords,
  recordsForAudience,
  renderContextPack,
  codeMapRoots,
  isTestPath,
  PACK_SECTIONS,
  shallowCodeMap,
} from "../../src/kernel/context-pack.js";
import type {
  CodeScope,
  PackSection,
} from "../../src/kernel/context-pack/types.js";
import type { Hold } from "../../src/kernel/mailbox/types.js";
import type { PromptLibrary } from "../../src/kernel/prompts.js";
import type { State, StepRecord, TaskFile } from "../../src/kernel/types.js";
import { generateScaleData } from "./scale-generate.js";

/** Synthetic checkout files `[relative path, line count]` the code map reads. */
const CHECKOUT_FILES: [string, number][] = [
  ["src/index.ts", 12],
  ["src/kernel/pack.ts", 24],
  ["src/kernel/store.ts", 18],
  ["src/kernel/derive.ts", 15],
  ["test/pack.test.ts", 9],
  ["test/store.test.ts", 7],
  ["docs/guide.md", 6],
];

/** Writes the synthetic checkout files and derives the shallow code map + scope. */
export function checkoutCodeMap(goalDir: string): {
  codeMap: string[];
  scope: CodeScope;
} {
  for (const [rel, lines] of CHECKOUT_FILES) {
    const full = path.join(goalDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "x\n".repeat(lines));
  }
  const codeMap = shallowCodeMap(CHECKOUT_FILES.map(([rel]) => rel));
  const counts = {
    sourceFiles: 0,
    sourceLines: 0,
    testFiles: 0,
    testLines: 0,
  };
  for (const [rel, lines] of CHECKOUT_FILES) {
    if (isTestPath(rel)) {
      counts.testFiles += 1;
      counts.testLines += lines;
    } else {
      counts.sourceFiles += 1;
      counts.sourceLines += lines;
    }
  }
  return { codeMap, scope: { roots: codeMapRoots(codeMap), ...counts } };
}

/** One goal state's records/tasks/state/holds, the pack funnel's inputs. */
export interface ScalePackData {
  records: StepRecord[];
  tasks: TaskFile[];
  state: State;
  holds: Hold[];
}

/** The fixed paths and texts every scale pack render shares. */
export interface ScalePackDeps {
  goalDir: string;
  tasksDir: string;
  planText: string;
  epicPlanText: string;
  epic: string;
  codeMap: string[];
  scope: CodeScope;
}

/**
 * The goal funnel + architect input and the epic funnel + epic input for one
 * data set. The epic funnel sees every task (`tasks: d.tasks`, as production);
 * only the epic pack's own task list is epic-scoped.
 */
export function scalePackInputs(
  deps: ScalePackDeps,
  d: ScalePackData,
): {
  funnel: ReturnType<typeof funnelSections>;
  architectInput: ContextPackInput;
  epicInput: ContextPackInput;
} {
  const funnel = funnelSections({
    concernRecords: d.records,
    debtRecords: goalDebtRecords(d.records, d.tasks, d.state.epics),
    tasks: d.tasks,
    scope: { audience: { kind: "goal" }, holds: d.holds },
    planText: deps.planText,
  });
  const architectInput: ContextPackInput = {
    goal: "scale-fixture",
    iteration: d.state.iteration,
    intentPath: path.join(deps.goalDir, "intent.md"),
    planPath: path.join(deps.goalDir, "plan.md"),
    checkout: deps.goalDir,
    integrationBranch: "factory/scale-fixture",
    headHash: "scalefixturehead0000000000000000000000000000",
    tasksDir: deps.tasksDir,
    dataPath: path.join(deps.goalDir, "iterations/10/context-data.json"),
    tasks: d.tasks,
    state: d.state,
    steers: [],
    setup: [],
    gates: [],
    forwarded: funnel.forwarded,
    debts: funnel.debts,
    codeMap: deps.codeMap,
    scope: deps.scope,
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
  const epicFunnel = funnelSections({
    concernRecords: d.records,
    debtRecords: recordsForAudience(d.records, d.tasks, {
      kind: "epic",
      epic: deps.epic,
    }),
    tasks: d.tasks,
    scope: { audience: { kind: "epic", epic: deps.epic }, holds: d.holds },
    planText: deps.epicPlanText,
  });
  const epicInput: ContextPackInput = {
    ...architectInput,
    epic: deps.epic,
    tasks: d.tasks.filter((t) => t.epic === deps.epic),
    planPath: path.join(deps.goalDir, `epics/${deps.epic}.md`),
    forwarded: epicFunnel.forwarded,
    debts: epicFunnel.debts,
    fullSections: [],
  };
  return { funnel, architectInput, epicInput };
}

/**
 * The architect-full and epic pack texts re-rendered from doubled-closed-
 * history data under this run's paths (or the base packs when the fixture
 * itself was built doubled).
 */
export function doubledPackTexts(
  deps: ScalePackDeps,
  base: { architectInput: ContextPackInput; epicInput: ContextPackInput },
  opts: {
    doubleHistory: boolean;
    distinctConcerns: number;
    preparerSections?: readonly PackSection[];
    prompts: PromptLibrary;
  },
): { architectPackPreparer: string; epicPack: string } {
  const fullSections = opts.preparerSections ?? PACK_SECTIONS;
  const doubledInputs = opts.doubleHistory
    ? base
    : scalePackInputs(deps, generateScaleData(true, opts.distinctConcerns));
  return {
    architectPackPreparer: renderContextPack(
      { ...doubledInputs.architectInput, fullSections },
      opts.prompts,
    ),
    epicPack: renderContextPack(doubledInputs.epicInput, opts.prompts),
  };
}
