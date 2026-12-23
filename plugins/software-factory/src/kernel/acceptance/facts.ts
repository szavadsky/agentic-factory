/** Building one turn's acceptance facts and their launch-folder file. */

import fs from "node:fs";
import path from "node:path";
import { writeTextSync } from "../agent/launch-folder-store.js";
import { knownDebtIds } from "../derive.js";
import type { Steer } from "../mailbox.js";
import { pmHistory } from "../pm/history.js";
import type { ClaimedSteer, PmCheck } from "../pm/turn-check-types.js";
import type { KernelRuntime, StepRecord } from "../types.js";
import type {
  AcceptanceFacts,
  PlanEdit,
  StepCheck,
  TurnContract,
} from "./types.js";

import { ACCEPTANCE_FILE, decodeFacts, encodeFacts } from "./facts-io.js";

export { ACCEPTANCE_FILE, decodeFacts, encodeFacts } from "./facts-io.js";

function slimClaim(steers: readonly ClaimedSteer[]): ClaimedSteer[] {
  return steers.map(({ id, epic, epics }) => ({
    id,
    ...(epic !== undefined ? { epic } : {}),
    ...(epics !== undefined ? { epics } : {}),
  }));
}

/** A live running set answers membership only; the file needs its members. */
function frozenCheck(check: PmCheck): PmCheck {
  if (check.mode === "steer") {
    return { ...check, claim: slimClaim(check.claim) };
  }
  if (check.mode !== "stall") return check;
  const { running, steerClaim } = check;
  return {
    ...check,
    ...(running
      ? {
          running: new Set(
            Object.keys(check.state.tasks).filter((slug) => running.has(slug)),
          ),
        }
      : {}),
    ...(steerClaim ? { steerClaim: slimClaim(steerClaim) } : {}),
  };
}

function pmFacts(
  records: StepRecord[],
  check: PmCheck,
): NonNullable<AcceptanceFacts["pm"]> {
  // The records themselves stay in the kernel: agents read derived facts only.
  const { records: _records, ...history } = pmHistory(records, check);
  return { check: frozenCheck(check), history };
}

/** The pre-turn facts of one turn, from the kernel's own reads. */
export async function turnFacts(
  runtime: KernelRuntime,
  turn: TurnContract & {
    step: string;
    slug?: string;
    generalSchema?: boolean;
    checks?: readonly StepCheck[];
    planEdit?: PlanEdit;
    pmCheck?: PmCheck;
  },
): Promise<AcceptanceFacts> {
  const { checks = [], pmCheck, ...rest } = turn;
  const records = await runtime.store.listRecords();
  const { flows, taskTypes, ingestion, architecture, hierarchy } =
    runtime.configs.process;
  return {
    ...rest,
    goalDir: runtime.paths.goalDir,
    goalCheckout: runtime.paths.goalCheckout,
    process: { flows, taskTypes, ingestion, architecture, hierarchy },
    parkAmends: runtime.limits.parkAmends,
    debtIds: knownDebtIds(records),
    checks,
    ...(pmCheck ? { pm: pmFacts(records, pmCheck) } : {}),
  };
}

/**
 * Adds a steer injected into a live PM rung to the folder's claim, so the
 * turn's self-check accepts its route as the kernel will.
 */
export function refreshSteerClaim(
  stepDir: string,
  claim: readonly Steer[],
): void {
  const file = path.join(stepDir, ACCEPTANCE_FILE);
  if (!fs.existsSync(file)) return;
  const facts = decodeFacts(fs.readFileSync(file, "utf8"));
  const check = facts.pm?.check;
  if (check?.mode === "steer") check.claim = slimClaim(claim);
  else if (check?.mode === "stall" && check.steerClaim) {
    check.steerClaim = slimClaim(claim);
  } else return;
  writeTextSync(file, encodeFacts(facts));
}
