/**
 * Readers for the record a saga turn runs in: its identity, pass, pack and
 * steered outcome, read from disk rather than prompt wording.
 */

import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import {
  type FakeTurnHandler,
  fakeTurnIdentity,
} from "../../src/harness/fake/index.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

export function stepOf(req: Parameters<FakeTurnHandler>[0]): string {
  return fakeTurnIdentity(req).step ?? "";
}

export function iterationOf(req: Parameters<FakeTurnHandler>[0]): string {
  return fakeTurnIdentity(req).record;
}

/** The record a turn runs in, read from its outcome path and started.yaml. */
export interface TurnRecord {
  dir: string;
  seq: number;
  iteration: number;
  step: string;
  architect?: string;
}

/** The record directory a turn's outcome path sits in. */
function recordDirOf(req: Parameters<FakeTurnHandler>[0]): string {
  const id = fakeTurnIdentity(req);
  if (!id.record || !req.outcomePath)
    throw new Error("turn carries no record directory");
  let dir = path.dirname(req.outcomePath);
  while (path.basename(dir) !== id.record) {
    const parent = path.dirname(dir);
    if (parent === dir)
      throw new Error(`no record directory for ${req.outcomePath}`);
    dir = parent;
  }
  return dir;
}

/** The turn's record identity: the directory name plus its started.yaml. */
export function turnRecord(req: Parameters<FakeTurnHandler>[0]): TurnRecord {
  const dir = recordDirOf(req);
  const name = path.basename(dir);
  const started = yaml.parse(
    fs.readFileSync(path.join(dir, "started.yaml"), "utf8"),
  ) as { step?: string; architect?: string };
  return {
    dir,
    seq: Number(name.slice(0, 5)),
    iteration: Number(/-i(\d+)-/.exec(name)?.[1] ?? 0),
    step: started.step ?? "",
    architect: started.architect,
  };
}

/** The epic a turn runs for, from its record; the top architect records none. */
export function epicOf(
  req: Parameters<FakeTurnHandler>[0],
): string | undefined {
  return turnRecord(req).architect;
}

/** A PM turn's scope: its epic, or `goal` for the top PM; undefined off a PM turn. */
export function pmScope(
  req: Parameters<FakeTurnHandler>[0],
): string | undefined {
  const turn = turnRecord(req);
  if (turn.step !== "pm") return undefined;
  return turn.architect ?? "goal";
}

/**
 * The saga pass a subarchitect turn runs: the bottom-up report pass runs before
 * the iteration's top architect turn, the top-down direction pass after it.
 * Read from the records on disk, so no prompt wording is involved.
 */
export function passOf(req: Parameters<FakeTurnHandler>[0]): string {
  const turn = turnRecord(req);
  if (turn.step !== "subarchitect") return "";
  const top = fs
    .readdirSync(path.dirname(turn.dir))
    .map((name) => /^(\d{5})-i(\d+)-architect-r\d+$/.exec(name))
    .filter(
      (match): match is RegExpExecArray =>
        match !== null && Number(match[2]) === turn.iteration,
    )
    .map((match) => Number(match[1]));
  if (top.length === 0) return "report";
  return turn.seq > Math.max(...top) ? "direction" : "report";
}

export function epicTurn(
  req: Parameters<FakeTurnHandler>[0],
  iteration: string,
  epic: string,
  pass: "report" | "direction",
): boolean {
  return (
    iterationOf(req).includes(iteration) &&
    epicOf(req) === epic &&
    passOf(req) === pass
  );
}

/** The context pack a rendered turn names. */
export function packOf(prompt: string): string {
  const match =
    /- `PK` = `([^`]+)`/.exec(prompt) ??
    /- `PACK` = `([^`]+)`/.exec(prompt) ??
    /- context pack: `([^`]+)`/.exec(prompt);
  if (!match?.[1]) throw new Error("turn prompt names no context pack");
  return match[1];
}

/** The pack a turn was pointed at, read from disk. */
export function readPack(req: Parameters<FakeTurnHandler>[0]): string {
  return fs.readFileSync(packOf(promptWithFolder(req)), "utf8");
}

/** The context data beside the pack a turn was pointed at, read from disk. */
export function readPackData(req: Parameters<FakeTurnHandler>[0]): string {
  return fs.readFileSync(
    packOf(promptWithFolder(req)).replace(
      /context-pack\.md$/,
      "context-data.json",
    ),
    "utf8",
  );
}

/** The outcome path a steered consult names. */
export function steeredOutcome(prompt: string): string {
  const match =
    /- `OU` = `([^`]+)`/.exec(prompt) ?? /- `OUTCOME` = `([^`]+)`/.exec(prompt);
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
