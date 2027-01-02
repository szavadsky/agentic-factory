import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import type { CheckResult } from "../../src/core/checks/types.js";
import { fakeTurnIdentity } from "../../src/harness/fake/index.js";
import type { TurnRequest } from "../../src/harness/types.js";
import { formatCause, readCause } from "../../src/kernel/cause.js";
import { derive } from "../../src/kernel/derive.js";
import type { DispatchState } from "../../src/kernel/dispatch-types.js";
import { STOPPED_TASK_SETTLER_STEP } from "../../src/kernel/pending-signal.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { shippedFlows } from "./shipped-flows.js";
import { LiveSteerSessions } from "../../src/kernel/sessions.js";
import type { testRuntimeComparison } from "../../src/kernel/test-runtimes.js";
import type {
  ArchitectureConfig,
  BoundaryStep,
  Cause,
  KernelRuntime,
  ProcessConfig,
  RecordStart,
  StepRecord,
  TaskFile,
  TurnSpec,
} from "../../src/kernel/types.js";

export function contextDataAt<T = unknown>(
  goalDir: string,
  iteration: number,
): T {
  return JSON.parse(
    fs.readFileSync(
      path.join(goalDir, `iterations/${iteration}/context-data.json`),
      "utf8",
    ),
  ) as T;
}

/**
 * The goal directory behind a turn's outcome path. The records marker written
 * at layout time names it; an older `<goal>/records/<record>/` layout falls
 * back to the records directory's parent.
 */
export function goalDirOfOutcome(outcomePath: string): string {
  const fileDir = path.dirname(outcomePath);
  const recordDir =
    path.basename(fileDir) === "outcome" ? path.dirname(fileDir) : fileDir;
  const recordsDir = path.dirname(recordDir);
  const marker = path.join(recordsDir, "goal.yaml");
  if (fs.existsSync(marker)) {
    const doc = yaml.parse(fs.readFileSync(marker, "utf8")) as {
      goalDir?: unknown;
    };
    if (typeof doc?.goalDir === "string") return doc.goalDir;
  }
  return path.dirname(recordsDir);
}

/**
 * A typed cause fixture from the text a record would carry: the same mapping
 * the store applies to records written before causes were typed, so a fixture's
 * kind cannot drift from the producer's.
 */
export function cause(text: string): Cause {
  const parsed = readCause(text);
  if (!parsed) throw new Error(`test cause ${JSON.stringify(text)} is empty`);
  return parsed;
}

/** Rendered cause text for assertions; an absent cause renders empty. */
export function causeText(value: Cause | undefined): string {
  return value ? formatCause(value) : "";
}

/** Boundary prompts and aliases the direct-runtime fixtures wire their run config for. */
export const TEST_BOUNDARY: Record<BoundaryStep, TurnSpec> = {
  architect: {
    prompt: "architect",
    alias: "architect",
    repairPrompt: "architect-repair",
    deliverable: "plan edit or stop decision",
  },
  digest: { prompt: "digest", alias: "digest" },
  front: {
    prompt: "front",
    alias: "front",
    deliverable: "class, task, and pack",
  },
  intent: { prompt: "intent", alias: "intent", deliverable: "intent edit" },
  packprep: {
    prompt: "pack-preparer",
    alias: "pack-preparer",
    deliverable: "pack section list",
  },
  techlead: {
    prompt: "tech-lead",
    alias: "tech-lead",
    deliverable: "plan verdict",
  },
  pm: { prompt: "pm", alias: "pm", deliverable: "task files" },
  report: { prompt: "report", alias: "pm", deliverable: "status report" },
  steward: {
    prompt: "steward",
    alias: "steward",
    deliverable: "merge resolution",
  },
  tester: { prompt: "tester", alias: "pm", deliverable: "slow-tier concerns" },
};

/** The architecture flow the direct-runtime fixtures run. */
export const TEST_ARCHITECTURE: ArchitectureConfig = {
  planReview: { prompt: "review-architect" },
  reviewers: ["plan-reviewer"],
  architectReturn: "on-technical-concerns",
  planReturn: { prompt: "architect-review-return" },
};

/** A test task; a legacy `scope` patch is accepted and dropped, as the parser does. */
export function task(
  slug: string,
  patch: Partial<TaskFile> & { scope?: string[] } = {},
): TaskFile {
  const { scope: _legacyScope, ...rest } = patch;
  return {
    slug,
    title: slug,
    kind: "development",
    flow: "implement-review",
    deps: [],
    relatedIntentSlugs: [],
    revision: 0,
    source: "test",
    body: "Do it.\nDone when: it works.",
    ...rest,
  };
}

export function rec(seq: number, patch: Partial<StepRecord> = {}): StepRecord {
  return {
    seq,
    iteration: 1,
    slug: "a",
    step: "implement",
    round: 1,
    actor: "agent",
    alias: "implementer",
    model: { id: "fake" },
    startedAt: new Date(0).toISOString(),
    endedAt: new Date(1000).toISOString(),
    ...patch,
  };
}

export function script(
  seq: number,
  patch: Partial<StepRecord> = {},
): StepRecord {
  return rec(seq, {
    actor: "script",
    alias: undefined,
    model: undefined,
    ...patch,
  });
}

export function recordStart(patch: Partial<RecordStart> = {}): RecordStart {
  return {
    iteration: 1,
    step: "implement",
    round: 1,
    actor: "agent",
    alias: "implementer",
    model: { id: "fake" },
    ...patch,
  };
}

/** The derived state of every task, from the files on disk. */
export async function deriveState(runtime: KernelRuntime) {
  const flows = runtime.configs.process.flows;
  return derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    Object.keys(flows).length === 0 ? shippedFlows() : flows,
  );
}

/** A runtime stub carrying only what the gate runners read: root and gates. */
export function runtimeWith(
  root: string,
  gates: KernelRuntime["configs"]["repo"]["gates"],
): KernelRuntime {
  return {
    paths: { repoRoot: root },
    store: { goalDir: root },
    configs: { repo: { gates } },
  } as unknown as KernelRuntime;
}

/** Asserts that `slug` is derived as `merged` against `records`. */
export async function expectTaskMerged(
  runtime: KernelRuntime,
  records: StepRecord[],
  slug = "task",
): Promise<void> {
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks[slug]?.status).toBe("merged");
}

/** A deferred promise and its resolver. */
export function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Races `promise` against a timer so a hung test fails with `failure`. */
export async function within<T>(
  promise: Promise<T>,
  ms: number,
  failure: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(failure)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The packaged implement-review flow with per-step follow-up overrides. */
export function followUpFlow(
  implement?: Record<string, unknown>,
  review?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    flows: {
      "implement-review": {
        steps: [
          { id: "qa", enabled: false },
          {
            id: "implement",
            prompt: "implementer",
            schema: "implement",
            alias: "implementer",
            ...(implement ? { followUp: implement } : {}),
          },
          {
            id: "review",
            prompt: "reviewer",
            alias: "reviewer",
            review: true,
            changeRequests: 2,
            deliverable: "verdict",
            ...(review ? { followUp: review } : {}),
          },
        ],
      },
    },
  };
}

/** A runtime stub with only what `promptVars` reads. */
export function promptVarsRuntime(): KernelRuntime {
  return {
    store: {
      goalDir: "/goal",
      pathOf: () => "/nonexistent/class.yaml",
      tasks: { path: (slug: string) => `/tasks/${slug}.md` },
      records: { checksLog: () => "/logs/checks" },
    },
    configs: {
      repo: { setup: [], gates: [] },
      process: {
        taskTypes: {
          development: {
            flow: "implement-review",
            kind: "development",
            schema: "outcome",
          },
        },
      },
    },
  } as unknown as KernelRuntime;
}

/** A failed checks record stamped at `seq` with `checks`. */
export function checksRecord(seq: number, checks: CheckResult[]): StepRecord {
  return script(seq, {
    step: "checks",
    ok: false,
    checks,
    startedAt: new Date(seq).toISOString(),
  });
}

export function processConfig(): ProcessConfig {
  return {
    taskTypes: {},
    flows: {},
    boundary: TEST_BOUNDARY,
    architecture: TEST_ARCHITECTURE,
    reminders: 1,
  };
}

export function basePackInput(
  testRuntimes?: ReturnType<typeof testRuntimeComparison>,
) {
  const tasks = [task("alpha")];
  return {
    goal: "demo",
    iteration: 2,
    intentPath: "/goal/intent.md",
    planPath: "/goal/plan.md",
    checkout: "/wt/demo",
    integrationBranch: "factory/demo",
    headHash: "abcdef1234567890",
    tasksDir: "/goal/tasks",
    dataPath: "/goal/iterations/2/context-data.json",
    tasks,
    state: derive(tasks, []),
    steers: [],
    setup: [],
    gates: [],
    ...(testRuntimes ? { testRuntimes } : {}),
    forwarded: [],
    debts: [],
  };
}

export async function parked(
  runtime: KernelRuntime,
  slug: string,
  text: string,
): Promise<void> {
  await runtime.store.appendRecord(
    scriptMeta(1, "park", { slug, round: 1, revision: 0 }),
    { ok: true, cause: cause(text) },
  );
}

export async function outboxMessages(
  runtime: KernelRuntime,
): Promise<string[]> {
  const messages: string[] = [];
  for (const file of await runtime.store.mailbox.files("outbox")) {
    const text = await runtime.store.mailbox.read("outbox", file);
    if (text !== null) {
      messages.push(text);
    }
  }
  return messages;
}

/** The dispatch state one wave end reads, with the flag-on maps empty as dispatch starts them. */
export function waveDispatchState(
  runtime: KernelRuntime,
  started: readonly string[] = [],
): DispatchState {
  return {
    runtime,
    opts: { iteration: 1 },
    iteration: 1,
    taskTurnsStarted: 0,
    planCheckFindings: [],
    running: new Map(),
    started: new Set(started),
    infra: new Map(),
    infraConsultedSlugs: new Set(),
    cancelled: false,
    seenSteers: new Set(),
    holds: [],
    liveSteers: new LiveSteerSessions(),
    sleep: async () => {},
    now: Date.now,
    launchStartedAt: Date.now(),
    launchSeqAfter: 0,
    usdLimit: runtime.limits.iterationUsd,
  };
}

/**
 * Binds a fake turn to its request by record-path identity; omitted fields match anything.
 * Concurrent tests bind this way so call order cannot hand a turn the wrong handler.
 */
export function whenTurn(want: {
  slug?: string;
  step?: string;
}): (req: TurnRequest) => boolean {
  return (req) => {
    const identity = fakeTurnIdentity(req, STOPPED_TASK_SETTLER_STEP);
    if (want.slug !== undefined && identity.slug !== want.slug) return false;
    if (want.step !== undefined && identity.step !== want.step) return false;
    return true;
  };
}
