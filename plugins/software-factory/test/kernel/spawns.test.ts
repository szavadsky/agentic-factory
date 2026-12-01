import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { mergeSpawns, transcriptSpawns } from "../../src/kernel/spawns.js";
import { makeTmp } from "../helpers/tmp.js";

/** One child transcript with the session header omp writes. */
function writeChild(dir: string, name: string, agent: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(
    file,
    `${JSON.stringify({ type: "session_init", agent })}\n`,
    "utf8",
  );
  return file;
}

describe("session transcript spawns", () => {
  it("reads direct child sessions with their agent and ignores nested ones", () => {
    const tmp = makeTmp("spawn-transcripts-");
    try {
      const parent = path.join(tmp, "parent.jsonl");
      fs.writeFileSync(parent, "");
      const dir = path.join(tmp, "parent");
      writeChild(dir, "ScoutReply", "scout");
      writeChild(dir, "TaskReply", "task");
      writeChild(path.join(dir, "ScoutReply"), "NestedTask", "task");
      fs.writeFileSync(path.join(dir, "notes.txt"), "not a session\n");

      expect(transcriptSpawns(parent)).toEqual([
        {
          name: "ScoutReply",
          kind: "scout",
          transcript: path.join(dir, "ScoutReply.jsonl"),
        },
        {
          name: "TaskReply",
          kind: "task",
          transcript: path.join(dir, "TaskReply.jsonl"),
        },
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps an unreadable header as an unknown kind and an absent directory as none", () => {
    const tmp = makeTmp("spawn-transcripts-");
    try {
      const parent = path.join(tmp, "parent.jsonl");
      fs.writeFileSync(parent, "");
      const dir = path.join(tmp, "parent");
      fs.mkdirSync(dir);
      const broken = path.join(dir, "Broken.jsonl");
      fs.writeFileSync(broken, '{"type":"session_init","agent":\n', "utf8");

      expect(transcriptSpawns(parent)).toEqual([
        { name: "Broken", kind: "unknown", transcript: broken },
      ]);
      expect(transcriptSpawns(path.join(tmp, "absent.jsonl"))).toEqual([]);
      expect(transcriptSpawns(undefined)).toEqual([]);
      fs.writeFileSync(path.join(tmp, "file-dir"), "");
      expect(() =>
        transcriptSpawns(path.join(tmp, "file-dir.jsonl")),
      ).toThrow();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("merges registry rows with transcript rows once, keeping the registry row", () => {
    const scout = {
      name: "epic-beta.scout",
      kind: "scout",
      transcript: "/sessions/epic-beta.scout.jsonl",
    };
    const extra = {
      name: "epic-beta.extra",
      kind: "scout",
      transcript: "/sessions/epic-beta.extra.jsonl",
    };
    expect(
      mergeSpawns([scout], [extra, { ...scout, kind: "unknown" }]),
    ).toEqual([scout, extra]);
    // A transcript ref names the same child even when the ids disagree.
    expect(
      mergeSpawns(
        [
          {
            name: "epic-beta.scout",
            kind: "scout",
            transcript: "/sessions/ScoutReply.jsonl",
          },
        ],
        [
          {
            name: "ScoutReply",
            kind: "scout",
            transcript: "/sessions/ScoutReply.jsonl",
          },
        ],
      ),
    ).toHaveLength(1);
    expect(mergeSpawns(undefined, [])).toBeUndefined();
  });
});
