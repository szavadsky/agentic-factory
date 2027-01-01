/** Cause and concern text for task endings, shared with the output kinds. */

import { makeCause } from "./cause.js";
import type { Cause, Concern, Ending } from "./types.js";

/** The typed cause for a stopping task ending. */
export function endingCause(
  ending:
    | Extract<Ending, { ending: "no-commit" }>
    | Extract<Ending, { ending: "do-not-integrate" }>,
): Cause {
  if (ending.ending === "no-commit") {
    return makeCause(ending.why, ending.note);
  }
  return makeCause(
    "do-not-integrate",
    `${ending.wrong}; would help: ${ending.wouldHelp}`,
  );
}

/**
 * The concern raised by a stopping task ending (`blocked`, `moot`, or
 * `do-not-integrate`). `integrate` and `already-done` raise no concern.
 */
export function endingConcern(
  slug: string,
  ending: Ending,
  evidence?: string,
): Concern | undefined {
  if (ending.ending === "integrate") return undefined;
  if (ending.ending === "no-commit") {
    if (ending.why === "already-done") return undefined;
    return {
      kind: "plan",
      text: `${slug} ${ending.why}: ${ending.note}`,
      ...(evidence ? { evidence } : {}),
    };
  }
  return {
    kind: "risk",
    text: `${slug} do not integrate: ${ending.wrong}; would help: ${ending.wouldHelp}`,
    ...(evidence ? { evidence } : {}),
  };
}
