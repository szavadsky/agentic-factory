/**
 * The ask an agent can read: the instruction plus the turn-map contents its
 * pointer names, when the map exists. A caller judging the ask's content (an
 * already-rendered fragment, a duplicate note, a recorded turn) reads this,
 * never the bare pointer text.
 */
import fs from "node:fs";

export function visibleAskText(prompt: string): string {
  const pointer = /Context map prepared for you: `([^`]+)`/.exec(prompt);
  if (!pointer) return prompt;
  try {
    return `${prompt}\n${fs.readFileSync(pointer[1]!, "utf8")}`;
  } catch {
    return prompt;
  }
}
