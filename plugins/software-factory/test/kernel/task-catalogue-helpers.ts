import fs from "node:fs";
import path from "node:path";
import {
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { loadConfigs } from "../../src/kernel/config.js";
import { derive } from "../../src/kernel/derive.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { State } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { type E2EGoal, writeTask } from "./e2e-helpers.js";
import { outcome } from "./test-env.js";

const PLAN = "# Plan\n\n## probe\nAnswer the probe question.\n";

export function typedTask(
  slug: string,
  type: string,
  body = "Answer the question.\n\nDone when: the answer is delivered.",
): string {
  return [
    "---",
    `slug: ${slug}`,
    `title: ${slug}`,
    `type: ${type}`,
    "deps: []",
    "source: front",
    "---",
    "",
    body,
    "",
  ].join("\n");
}

export function outsideFile(name: string): { dir: string; file: string } {
  const dir = makeTmp("factory-nogit-");
  return { dir, file: path.join(dir, name) };
}

export function architect(
  goal: E2EGoal,
  decision: "continue" | "done",
): FakeTurnHandler {
  return (req, ctx) => {
    if (decision === "continue")
      fs.appendFileSync(goal.planPath, `\n${PLAN}`, "utf8");
    ctx.writeOutcome(outcome({ summary: `architect ${decision}`, decision }));
    return fakeTurnResult(req);
  };
}

export function pmWrites(goal: E2EGoal, task: string): FakeTurnHandler {
  return (req, ctx) => {
    writeTask(goal.goalDir, task);
    ctx.writeOutcome(outcome({ summary: "filed the task" }));
    return fakeTurnResult(req);
  };
}

export function deliversOutside(
  file: string,
  text: string,
  summary: string,
  changeSummary?: string,
): FakeTurnHandler {
  return (req, ctx) => {
    fs.writeFileSync(file, text);
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary,
        ...(changeSummary ? { changeSummary } : {}),
      }),
    );
    return fakeTurnResult(req);
  };
}

/** Goal state derived with the repo's configured task types, so typed files parse. */
export async function typedStateOf(goal: E2EGoal): Promise<State> {
  const configs = loadConfigs(goal.repo.dir);
  const store = createFolderStore(
    goal.goalDir,
    undefined,
    configs.process.taskTypes,
    undefined,
    goal.recordsDir,
  );
  return derive(
    await store.listTasks(),
    await store.listRecords(),
    configs.process.flows,
  );
}

export { approver as approve } from "./saga-helpers.js";
