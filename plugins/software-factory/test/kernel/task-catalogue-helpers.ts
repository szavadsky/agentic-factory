import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { makeTmp } from "../helpers/tmp.js";
import { type E2EGoal, outcome, writeTask } from "./e2e-helpers.js";

export const PLAN = "# Plan\n\n## probe\nAnswer the probe question.\n";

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
    expect(req.prompt).toContain("You are the architect");
    if (decision === "continue")
      fs.appendFileSync(goal.planPath, `\n${PLAN}`, "utf8");
    ctx.writeOutcome(outcome({ summary: `architect ${decision}`, decision }));
    return fakeTurnResult(req);
  };
}

export function pmWrites(goal: E2EGoal, task: string): FakeTurnHandler {
  return (req, ctx) => {
    expect(req.prompt).toContain("You are the PM");
    writeTask(goal.goalDir, task);
    ctx.writeOutcome(outcome({ summary: "filed the task" }));
    return fakeTurnResult(req);
  };
}

export function deliversOutside(
  file: string,
  text: string,
  summary: string,
): FakeTurnHandler {
  return (req, ctx) => {
    expect(req.prompt).toContain("- spike report: ``");
    expect(req.prompt).not.toContain("Commit the report at");
    fs.writeFileSync(file, text);
    ctx.writeOutcome(outcome({ summary }));
    return fakeTurnResult(req);
  };
}

export function approve(): FakeTurnHandler {
  return (req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "approved", verdict: "approve" }));
    return fakeTurnResult(req);
  };
}

export async function recordsOf(goal: E2EGoal) {
  return createFolderStore(
    goal.goalDir,
    undefined,
    {},
    undefined,
    goal.recordsDir,
  ).listRecords();
}
