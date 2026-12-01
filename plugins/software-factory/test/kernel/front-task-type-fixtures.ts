/** The fixtures shared by the front's task-type tests and its stranded recovery. */
import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { type E2EGoal, makeGoal, outcome, writeTask } from "./e2e-helpers.js";

/** The package types retyped as spikes, so `feature` is the only development type. */
export const SPIKE_ONLY_DEFAULTS = [
  "taskTypes:",
  "  development: { kind: spike }",
  "  analysis: { kind: spike }",
  "  computer-use: { kind: spike }",
  "  noqa: { kind: spike }",
  "  trivial: { kind: spike }",
];

/** A process layer with two development types for the same task class. */
export const TWO_TYPE_PROCESS = [
  "flows:",
  "  feature:",
  "    steps:",
  "      - id: implement",
  "        prompt: implementer",
  "        alias: implementer",
  "  quick:",
  "    steps:",
  "      - id: implement",
  "        prompt: implementer",
  "        alias: implementer",
  ...SPIKE_ONLY_DEFAULTS,
  "  feature:",
  "    flow: feature",
  "    kind: development",
  "    schema: outcome",
  "    group: delivery",
  "    useWhen: a feature-sized change that ships after one implement turn",
  "  quick:",
  "    flow: quick",
  "    kind: development",
  "    schema: outcome",
  "    group: delivery",
  "    useWhen: a quick change that ships after one implement turn",
  "",
].join("\n");

/** A process layer with one development type for the task class. */
export const SINGLE_TYPE_PROCESS = [
  "flows:",
  "  feature:",
  "    steps:",
  "      - id: implement",
  "        prompt: implementer",
  "        alias: implementer",
  ...SPIKE_ONLY_DEFAULTS,
  "  feature:",
  "    flow: feature",
  "    kind: development",
  "    schema: outcome",
  "    group: delivery",
  "    useWhen: a feature-sized change that ships after one implement turn",
  "",
].join("\n");

export function singleTypeGoal(): E2EGoal {
  return makeGoal({ classYaml: null, processYaml: SINGLE_TYPE_PROCESS });
}

export function twoTypeGoal(): E2EGoal {
  return makeGoal({ classYaml: null, processYaml: TWO_TYPE_PROCESS });
}

export function writeClass(goal: E2EGoal, text: string): void {
  fs.writeFileSync(path.join(goal.goalDir, "class.yaml"), text, "utf8");
}

export function writePack(goal: E2EGoal): void {
  const file = path.join(goal.goalDir, contextPackRelPath(1));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "# Front pack\n\n- the change touches one file\n");
}

/** A front task file that names a configured task type instead of a flow. */
export function typedTask(slug: string, file: string, type: string): string {
  return [
    "---",
    `slug: ${slug}`,
    `title: Create ${file}`,
    `type: ${type}`,
    "deps: []",
    "source: front",
    "---",
    "",
    `Create ${file}.`,
    "",
    `Done when: ${file} exists.`,
    "",
  ].join("\n");
}

/** The front classifies a task but leaves the task file for a follow-up. */
export function classifyOnlyFront(goal: E2EGoal): FakeTurnHandler {
  return (req, ctx) => {
    expect(req.prompt).toContain("You are the front");
    expect(req.prompt).not.toContain("`feature` or `quick` for task");
    writePack(goal);
    writeClass(goal, "class: task\nslug: feat\n");
    ctx.writeOutcome(outcome({ summary: "classified task" }));
    return fakeTurnResult(req);
  };
}

/** A resumed front turn writes the typed task after learning the class. */
export function typedFollowUpFront(
  goal: E2EGoal,
  type: string,
): FakeTurnHandler {
  return (req, ctx) => {
    expect(req.session).toBeDefined();
    expect(req.prompt).toContain("`feature` or `quick` for task");
    writeTask(goal.goalDir, typedTask("feat", "feat.txt", type));
    ctx.writeOutcome(outcome({ summary: "typed the task" }));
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
