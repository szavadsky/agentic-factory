import fs from "node:fs";
import path from "node:path";
import {
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { outcome } from "./s2-helpers.js";

export const PLAN = `# Milestone 1 — files

## alpha
Create alpha.txt.

## beta
Create beta.txt after alpha.

## delta
Create delta.txt.

## gamma
Create gamma.txt.
`;

export function writePlan(runtime: KernelRuntime): void {
  fs.writeFileSync(path.join(runtime.store.goalDir, "plan.md"), PLAN, "utf8");
}

/** The boundary's steer turn: route each pending steer before the architect. */
export function routesSteers(
  routes: { steer: string; route: "architect" | "stall" }[],
): FakeTurnHandler {
  return (req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: `routed ${routes.map((entry) => entry.steer).join(", ")}`,
        steerRoutes: routes,
      }),
    );
    return fakeTurnResult(req);
  };
}

export { approver } from "./saga-helpers.js";
export { deriveState as tasks } from "./helpers.js";
export { editPlan, implementer, writeHold } from "./steer-helpers.js";
