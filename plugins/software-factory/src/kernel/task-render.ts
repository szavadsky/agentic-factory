import yaml from "yaml";
import type { TaskFile } from "./types.js";

/** A task file: frontmatter of the set fields, then the body. */
export function renderTaskFile(task: TaskFile): string {
  const front: Record<string, unknown> = {
    slug: task.slug,
    title: task.title,
  };
  if (task.type !== undefined) front.type = task.type;
  else Object.assign(front, { kind: task.kind, flow: task.flow });
  front.deps = task.deps;
  if (task.relatedIntentSlugs.length > 0)
    front.relatedIntentSlugs = task.relatedIntentSlugs;
  if (task.epic !== undefined) front.epic = task.epic;
  if (task.order !== undefined) front.order = task.order;
  if (task.tier) front.tier = task.tier;
  if (task.revision > 0) front.revision = task.revision;
  if (task.base) front.base = task.base;
  if (task.replaces?.length) front.replaces = task.replaces;
  if (task.milestone !== undefined) front.milestone = task.milestone;
  if (task.concerns?.length) front.concerns = task.concerns;
  if (task.source) front.source = task.source;
  if (task.design?.length) front.design = task.design;
  if (task.envNotes?.length) front.envNotes = task.envNotes;
  if (task.repairTurns !== undefined) front.repairTurns = task.repairTurns;
  if (task.turnMinutes !== undefined) front.turnMinutes = task.turnMinutes;
  if (task.advisory !== undefined) front.advisory = task.advisory;
  if (task.fixes?.length) front.fixes = task.fixes;
  if (task.simpleUpscope !== undefined)
    front.simpleUpscope = task.simpleUpscope;
  return `---\n${yaml.stringify(front).trimEnd()}\n---\n\n${task.body.trim()}\n`;
}
