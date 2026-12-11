import { describe, expect, it } from "bun:test";
import { makeCause } from "../../src/kernel/cause.js";
import { admitAction } from "../../src/kernel/dispatch-admit.js";
import { epicDrainsEnabled } from "../../src/kernel/dispatch-state.js";
import type { DispatchState } from "../../src/kernel/dispatch-types.js";
import { applyUrgentDrain } from "../../src/kernel/dispatch-urgent.js";
import { LiveSteerSessions } from "../../src/kernel/sessions.js";
import type {
  Action,
  KernelRuntime,
  State,
  TaskState,
} from "../../src/kernel/types.js";
import { task } from "./helpers.js";
import { noBound } from "../helpers/consult-bound.js";

type Hierarchy = NonNullable<KernelRuntime["configs"]["process"]["hierarchy"]>;
const FLAG_ON = { depth: 2, allowParallelArchitectFlows: true } as Hierarchy;

function dispatchState(over: Partial<DispatchState>): DispatchState {
  return {
    runtime: {
      stopFile: "/nonexistent/STOP",
      configs: { process: { hierarchy: FLAG_ON } },
      store: { appendRecord: async () => {} },
    } as unknown as KernelRuntime,
    opts: { ...noBound },
    iteration: 1,
    taskTurnsStarted: 0,
    planCheckFindings: [],
    running: new Map(),
    started: new Set(),
    infra: new Map(),
    infraConsultedSlugs: new Set(),
    cancelled: false,
    drain: undefined,
    epicDrains: new Map(),
    epicConsultsInFlight: new Set(),
    boundarySteers: new Set(),
    seenSteers: new Set(),
    holds: [],
    liveSteers: new LiveSteerSessions(),
    sleep: async () => {},
    now: Date.now,
    launchStartedAt: 0,
    launchSeqAfter: 0,
    ...over,
  };
}

function epicDrainedState(over: Partial<DispatchState> = {}): DispatchState {
  const state = dispatchState(over);
  expect(epicDrainsEnabled(state.runtime)).toBe(true);
  applyUrgentDrain(state, { epics: [{ id: "s1", epic: "e1" }] });
  return state;
}

async function admit(
  state: DispatchState,
  kind: "checks" | "merge",
  slug: string,
  epic: string | undefined,
  turns: number,
): Promise<boolean> {
  const t = task(slug, epic === undefined ? {} : { epic });
  const snapshot = {
    tasks: { [slug]: { turns, round: 1 } as TaskState },
  } as unknown as State;
  const action = { kind, slug } as Action & { slug: string };
  await admitAction(
    state,
    action,
    [t],
    snapshot,
    { slugs: new Set() } as never,
    0,
    [],
    new Set(),
  );
  const admitted = state.running.has(slug);
  await Promise.all([...state.running.values()].map((r) => r.promise));
  return admitted;
}

describe("admitScript epic drain", () => {
  for (const kind of ["checks", "merge"] as const) {
    it(`refuses ${kind} for an unstarted task of a drained epic, admits another epic's`, async () => {
      const state = epicDrainedState();
      expect(await admit(state, kind, "a", "e1", 0)).toBe(false);
      expect(await admit(state, kind, "b", "e2", 0)).toBe(true);
      expect(await admit(state, kind, "c", undefined, 0)).toBe(true);
    });

    it(`lets a started task of a drained epic run ${kind}`, async () => {
      const state = epicDrainedState({ started: new Set(["a"]) });
      expect(await admit(state, kind, "a", "e1", 0)).toBe(true);
    });

    it(`lets a task that spent turns run ${kind} while its epic drains`, async () => {
      const state = epicDrainedState();
      expect(await admit(state, kind, "a", "e1", 2)).toBe(true);
    });

    it(`refuses ${kind} for every unstarted task on the goal drain`, async () => {
      const state = dispatchState({
        drain: makeCause("boundary", "limit"),
      });
      expect(await admit(state, kind, "a", "e1", 0)).toBe(false);
      expect(await admit(state, kind, "c", undefined, 0)).toBe(false);
    });
  }
});
