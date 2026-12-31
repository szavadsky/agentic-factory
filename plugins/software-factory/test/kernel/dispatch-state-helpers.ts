import type { DispatchState } from "../../src/kernel/dispatch-types.js";
import { LiveSteerSessions } from "../../src/kernel/sessions.js";
import { createSlotWake } from "../../src/kernel/slot-wake.js";
import type { KernelRuntime } from "../../src/kernel/types.js";

/** A minimal dispatch state for admission and slot tests. */
export function slotTestState(runtime: KernelRuntime): DispatchState {
  return {
    runtime,
    opts: {},
    iteration: 1,
    taskTurnsStarted: 0,
    planCheckFindings: [],
    running: new Map(),
    started: new Set(),
    infra: new Map(),
    infraConsultedSlugs: new Set(),
    cancelled: false,
    seenSteers: new Set(),
    holds: [],
    liveSteers: new LiveSteerSessions(),
    slotWake: createSlotWake(),
    sleep: async () => {},
    now: Date.now,
    launchStartedAt: 0,
    launchSeqAfter: 0,
  };
}
