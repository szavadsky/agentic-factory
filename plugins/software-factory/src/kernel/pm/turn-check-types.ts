/** What one PM ladder rung is judged against after its turn. */

import type { ForwardedConcern } from "../context-pack/types.js";
import type { OpenDebt } from "../derive.js";
import type { Steer } from "../mailbox.js";
/** The steer fields PM acceptance reads: identity and epic ownership, never its text. */ export type ClaimedSteer =
  Pick<Steer, "id" | "epic" | "epics">;
import type { PlanCheckFollowUp, State, StepRecord } from "../types.js";
import type { StoredBaseline } from "./plan-sessions-types.js";
import type {
  PlanSnapshot,
  PmScope,
  RunningSlugs,
  StallTurnValidation,
} from "./types.js";

interface PmCheckBase {
  iteration: number;
  /** The rung's 1-based position in its ladder. */
  round: number;
  state: State;
  plansBefore: PlanSnapshot[];
  /** The task texts the turn started from. */
  taskSnapshot: Map<string, string>;
  /** Findings the graph raised before the turn; no rung can fix them. */
  baselineKeys: ReadonlySet<string>;
}

export type PmCheck = PmCheckBase &
  (
    | {
        mode: "derive";
        scope: PmScope;
        scopePlans: PlanSnapshot[];
        bulletBaseline: StoredBaseline | null;
      }
    | {
        mode: "stall";
        slugs: string[];
        running?: RunningSlugs;
        steerClaim?: readonly ClaimedSteer[];
        steerScope?: PmScope;
        concerns: readonly ForwardedConcern[];
        debts: readonly OpenDebt[];
        /** Folded slugs whose text before the turn a self-check cannot rebuild: their kept text is the kernel's to judge. */ unreadFolds?: ReadonlySet<string>;
      }
    | {
        mode: "plan-check";
        followUps: PlanCheckFollowUp[];
        /** Texts of the concerns the follow-ups cite, as the brief showed them. */
        concernTexts: ReadonlyMap<string, string>;
        scope?: PmScope;
      }
    | {
        mode: "steer";
        claim: readonly ClaimedSteer[];
        scope?: PmScope;
        sharedSteers?: ReadonlySet<string>;
      }
  );

export type StallCheck = Extract<PmCheck, { mode: "stall" }>;

/** The record-derived facts the rung checks read. */
export interface PmHistory {
  amendsUsed: ReadonlyMap<string, number>;
  debtIds: ReadonlySet<string>;
  /** The kernel's live records; absent in a launch folder's copy. */
  records?: StepRecord[];
}

export interface PmTurnVerdict {
  findings: string[];
  /** The findings the turn introduced: the ones that fail the rung. */
  introduced: string[];
  /** A stall rung's acceptance data beside its findings. */
  stall?: StallTurnValidation;
}
