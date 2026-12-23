/** Cached continuation variants and launch-folder rendering of one turn's asks. */

import { withFallbackNote } from "./chain-resume.js";
import type { LaunchFolderSession } from "./launch-folder.js";
import type { ReferencedChange } from "./launch-folder-types.js";
import type { ChainInstruction } from "./types.js";

type TurnAskMapper = (
  key: string,
  render: () => string,
  note?: string,
  variables?: readonly string[],
  changes?: readonly ReferencedChange[],
  appended?: string,
) => ChainInstruction;

/**
 * Renders asks through the turn's launch folder: raw renders are cached per
 * key and folder-rendered asks per key, applied note and whether they link
 * changes (a role without a resumed template renders resumed and fresh legs
 * under one key), so legs reuse renders and a relaunch note is not rendered
 * twice.
 */
export function turnAskMapper(
  values: () => Readonly<Record<string, unknown>>,
  folder: LaunchFolderSession,
): TurnAskMapper {
  const rendered = new Map<string, string>();
  const prepared = new Map<string, ChainInstruction>();
  return (
    key,
    render,
    note = "",
    variables?: readonly string[],
    changes: readonly ReferencedChange[] = [],
    appended?: string,
  ) => {
    const cachedRaw = rendered.get(key);
    const raw = cachedRaw ?? render();
    if (cachedRaw === undefined) rendered.set(key, raw);
    const prompt = withFallbackNote(raw, note);
    const applied = prompt === raw ? "" : note.trim();
    const cacheKey = `${key}\u0000${applied}\u0000${changes.length}\u0000${appended ?? ""}`;
    const cached = prepared.get(cacheKey);
    if (cached !== undefined) return cached;
    const trimmedAppended = appended?.trim() ?? "";
    const instruction = {
      prompt: folder.render(
        trimmedAppended ? `${prompt}\n${trimmedAppended}` : prompt,
        values(),
        variables,
        changes,
      ),
    };
    prepared.set(cacheKey, instruction);
    return instruction;
  };
}
