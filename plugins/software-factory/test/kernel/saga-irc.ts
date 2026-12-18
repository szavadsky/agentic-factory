/**
 * The live-child IRC fixture: beta child transcripts and the fake
 * live-agent registry the steered-child tests drive.
 */

import fs from "node:fs";
import path from "node:path";
import type { LiveAgents, SubagentInfo } from "../../src/harness/types.js";

/** What the live-child monitor exposes to the tests. */
export interface SagaIrcState {
  childLive: boolean;
  polls: number;
  childSteer: ((id: string, message: string) => void) | undefined;
  steers: Array<{ id: string; message: string }>;
  /** When set, every later registry read throws this message. */
  listFailure?: string;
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

/** Beta child transcript fixtures (including nested grandchildren). */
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
