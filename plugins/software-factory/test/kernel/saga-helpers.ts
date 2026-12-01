/**
 * The depth-2 saga fixture shared by the saga tests: the two-epic register and
 * plans, the task/plan turn shapes, and the prompt readers the assertions use.
 */

import fs from "node:fs";
import path from "node:path";
import {
  type FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { LiveAgents, SubagentInfo } from "../../src/harness/types.js";
import { makeGoal, outcome } from "./e2e-helpers.js";

export const SAGA_PROCESS = "hierarchy:\n  depth: 2\n";

export const GOAL_PLAN = `# Milestone 1

## Architect register

- epic \`alpha\` | architect \`subarchitect\` | plan \`epics/alpha.md\` | scope \`alpha.txt\` | opened i1 | active
- epic \`beta\` | architect \`subarchitect\` | plan \`epics/beta.md\` | scope \`beta.txt\` | opened i1 | active
`;

export const ALPHA_PLAN = `# Epic alpha

## Milestone 1

- \`alpha.build\` — create alpha.txt.
  - done: alpha.txt exists.
`;

export const BETA_PLAN = `# Epic beta

## Milestone 1

- \`beta.build\` — create beta.txt.
  - done: beta.txt exists.
`;

export function epicTask(slug: string, epic: string, file: string): string {
  return [
    "---",
    `slug: ${slug}`,
    `title: Create ${file}`,
    "kind: development",
    "flow: implement-review",
    "deps: []",
    `scope: [${file}]`,
    `epic: ${epic}`,
    "source: plan",
    "---",
    "",
    `Create ${file}.`,
    "",
    `Done when: ${file} exists.`,
    "",
  ].join("\n");
}

/** A turn that writes the task's file; `before` posts any steer it must drop. */
export function implementer(
  file: string,
  before?: () => void | Promise<void>,
): FakeTurnHandler {
  return async (req, ctx) => {
    await before?.();
    fs.writeFileSync(path.join(req.cwd!, file), `${file}\n`, "utf8");
    ctx.writeOutcome(outcome({ summary: `${file} created` }));
    return fakeTurnResult(req);
  };
}

export function approver(summary: string): FakeTurnHandler {
  return (req, ctx) => {
    ctx.writeOutcome(outcome({ summary, verdict: "approve" }));
    return fakeTurnResult(req);
  };
}

export function stepOf(req: Parameters<FakeTurnHandler>[0]): string {
  return fakeTurnIdentity(req).step ?? "";
}

export function iterationOf(req: Parameters<FakeTurnHandler>[0]): string {
  return fakeTurnIdentity(req).record;
}

/** The saga pass a subarchitect turn runs, from its rendered turn block. */
export function passOf(req: Parameters<FakeTurnHandler>[0]): string {
  const match = /- pass: `([^`]+)`/.exec(req.prompt);
  return match?.[1] ?? "";
}

/** The context pack a rendered turn names. */
export function packOf(prompt: string): string {
  const match = /- context pack: `([^`]+)`/.exec(prompt);
  if (!match?.[1]) throw new Error("turn prompt names no context pack");
  return match[1];
}

/** The pack a turn was pointed at, read from disk. */
export function readPack(req: Parameters<FakeTurnHandler>[0]): string {
  return fs.readFileSync(packOf(req.prompt), "utf8");
}

/** The outcome path a steered consult names. */
export function steeredOutcome(prompt: string): string {
  const match = /- outcome path: `([^`]+)`/.exec(prompt);
  if (!match?.[1]) throw new Error("steered consult names no outcome path");
  return match[1];
}

/** Drops an epic-scoped steer into the inbox as a writer would. */
export function writeEpicSteer(
  goalDir: string,
  id: string,
  epic: string,
  text: string,
): void {
  const inbox = path.join(goalDir, "mailbox/inbox");
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(
    path.join(inbox, `${id}.md`),
    `---\nepic: ${epic}\n---\n\n${text}.\n`,
    "utf8",
  );
}

/** What the live-child monitor exposes to the tests. */
export interface SagaIrcState {
  childLive: boolean;
  polls: number;
  childSteer: ((id: string, message: string) => void) | undefined;
  steers: Array<{ id: string; message: string }>;
  /** When set, every later registry read throws this message. */
  listFailure?: string;
}

/** The shared state of a steered-consult test. */
export interface SagaIrcCtx {
  goal: ReturnType<typeof makeGoal>;
  planPath: string;
  alphaPlan: string;
  betaPlan: string;
  childFile: string;
  alphaChildFile: string;
  harness: FakeHarness;
  live: SagaIrcState;
}

/** The steered child's own spawns, dot-qualified under its registry name. */
function ircChildSpawns(betaFile: string): SubagentInfo[] {
  const dir = betaFile.replace(/\.jsonl$/, "");
  return [
    {
      id: "epic-beta.scout",
      agent: "scout",
      status: "completed",
      sessionFile: path.join(dir, "epic-beta.scout.jsonl"),
    },
    {
      id: "epic-beta.task",
      agent: "task",
      status: "completed",
      sessionFile: path.join(dir, "epic-beta.task.jsonl"),
    },
    // A grandchild is not this subarchitect's spawn and must never be
    // flattened into its consult record.
    {
      id: "epic-beta.scout.task",
      agent: "task",
      status: "completed",
      sessionFile: path.join(
        dir,
        "epic-beta.scout",
        "epic-beta.scout.task.jsonl",
      ),
    },
  ];
}

/** Writes one child transcript with the session header omp records for it. */
function writeChildTranscript(
  sessionFile: string,
  name: string,
  agent: string,
  nested = "",
): string {
  const dir = path.join(sessionFile.replace(/\.jsonl$/, ""), nested);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(
    file,
    `${[
      JSON.stringify({
        type: "session",
        version: 3,
        id: `session-${name}`,
        parentSession: sessionFile,
      }),
      JSON.stringify({ type: "session_init", agent }),
    ].join("\n")}\n`,
    "utf8",
  );
  return file;
}

/**
 * The beta child's transcript directory: the children the closing registry
 * read never returned, plus a nested grandchild the scan must not flatten.
 */
export function writeBetaTranscripts(sessionFile: string): void {
  writeChildTranscript(sessionFile, "epic-beta.scout", "scout");
  writeChildTranscript(sessionFile, "epic-beta.task", "task");
  writeChildTranscript(sessionFile, "epic-beta.extra", "scout");
  writeChildTranscript(
    sessionFile,
    "epic-beta.extra.task",
    "task",
    "epic-beta.scout",
  );
}

/** The live child registry: first poll before admission, then steerable. */
export function ircLiveAgents(
  state: SagaIrcState,
  childFiles: { alpha: string; beta: string },
): LiveAgents {
  return {
    // The first poll answers before the children are admitted, so the monitor
    // exercises the retry the probe saw ("Subagent not running").
    list: async () => {
      if (state.listFailure) throw new Error(state.listFailure);
      state.polls += 1;
      if (!state.childLive || state.polls <= 1) return [];
      const direct = (["alpha", "beta"] as const).map((epic) => ({
        id: `epic-${epic}`,
        agent: "subarchitect",
        status: "running",
        sessionFile: childFiles[epic],
      }));
      const spawned = state.steers.some((steer) => steer.id === "epic-beta")
        ? ircChildSpawns(childFiles.beta)
        : [];
      return [...direct, ...spawned];
    },
    steer: async (id, message) => {
      if (!state.childLive) throw new Error(`Subagent not running: ${id}`);
      state.steers.push({ id, message });
      state.childSteer?.(id, message);
    },
  };
}
