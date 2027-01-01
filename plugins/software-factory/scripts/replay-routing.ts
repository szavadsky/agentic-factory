/** Names the intent behind each difference the engine's departures cause. */
import type { TaskFile } from "../src/kernel/types.js";
import type { Departure } from "./replay-flow-types.js";
import type { ReplayDifference } from "./replay-oracle-types.js";

/**
 * A task's differences are explained by the departures its engine, or that of
 * a task it depends on, took since that task last matched today's reducer.
 * Global differences follow only when every task difference is explained.
 * `matchedAt` carries the last matching seq per task across records.
 */
export function attributeDifferences(
  diffs: ReplayDifference[],
  departures: ReadonlyMap<string, readonly Departure[]>,
  matchedAt: Map<string, number>,
  tasks: TaskFile[],
  seq: number,
) {
  const deps = new Map(tasks.map((task) => [task.slug, task.deps]));
  const differing = new Set(diffs.flatMap((diff) => diff.slug ?? []));
  const intents = (slug: string) => {
    const found = new Set<string>();
    const pending = [slug];
    const seen = new Set<string>();
    for (const next of pending) {
      if (seen.has(next)) continue;
      seen.add(next);
      pending.push(...(deps.get(next) ?? []));
      for (const departure of departures.get(next) ?? [])
        if (departure.seq > (matchedAt.get(next) ?? 0))
          found.add(departure.intent);
    }
    return [...found].sort();
  };
  const all = new Set<string>();
  let unexplained = false;
  for (const diff of diffs) {
    if (!diff.slug) continue;
    const found = intents(diff.slug);
    if (!found.length) unexplained = true;
    else diff.intentSlugs = found;
    for (const intent of found) all.add(intent);
  }
  if (!unexplained && all.size)
    for (const diff of diffs)
      if (!diff.slug) diff.intentSlugs = [...all].sort();
  for (const task of tasks)
    if (!differing.has(task.slug)) matchedAt.set(task.slug, seq);
}
