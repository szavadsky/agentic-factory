import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import {
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { outcome } from "./test-env.js";

const PLAN = `# Milestone 1 — files

## alpha
Create alpha.txt.

## beta
Create beta.txt.
`;

export function writePlan(runtime: KernelRuntime): void {
  fs.writeFileSync(path.join(runtime.store.goalDir, "plan.md"), PLAN, "utf8");
}

export function editPlan(runtime: KernelRuntime): void {
  fs.appendFileSync(
    path.join(runtime.store.goalDir, "plan.md"),
    "\n## architect edit\n",
    "utf8",
  );
}

export function writeHold(
  runtime: KernelRuntime,
  steer: string,
  slugs: string[],
  goal = false,
): void {
  const dir = holdsDir(runtime.store);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${steer}.yaml`),
    yaml.stringify({ slugs, goal }),
    "utf8",
  );
}

export function implementer(
  file: string,
  before?: (cwd: string) => Promise<void> | void,
): FakeTurnHandler {
  return async (req, ctx) => {
    await before?.(req.cwd!);
    fs.writeFileSync(path.join(req.cwd!, file), `${file}\n`, "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: `${file} implemented`,
        changeSummary: `${file} implemented`,
      }),
    );
    return fakeTurnResult(req);
  };
}

export { approver } from "./saga-helpers.js";

export function outboxOf(runtime: KernelRuntime, steer: string): string {
  return fs.readFileSync(
    path.join(runtime.store.goalDir, "mailbox/outbox", `steer-${steer}.md`),
    "utf8",
  );
}

export function inboxHas(runtime: KernelRuntime, steer: string): boolean {
  return fs.existsSync(
    path.join(runtime.store.goalDir, "mailbox/inbox", `${steer}.md`),
  );
}
export { deriveState as stateOf } from "./helpers.js";

export function routeIntent(runtime: KernelRuntime): FakeTurnHandler {
  return (req, ctx) => {
    writeHold(runtime, "s1", ["beta"]);
    ctx.writeOutcome(
      outcome({
        summary: "s1 amends intent",
        steerRoutes: [{ steer: "s1", route: "intent" }],
      }),
    );
    return fakeTurnResult(req);
  };
}
