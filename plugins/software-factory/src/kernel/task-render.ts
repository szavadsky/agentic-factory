import yaml from "yaml";
import type { TaskFile } from "./types.js";

/** An optional field a task file states: neither absent, blank nor an empty list. */
function isStated([, value]: [string, unknown]): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return value !== undefined && value !== "";
}

/** A task file: frontmatter of the set fields, then the body. */
export function renderTaskFile(task: TaskFile): string {
  const optional = {
    relatedIntentSlugs: task.relatedIntentSlugs,
    epic: task.epic,
    order: task.order,
    tier: task.tier,
    revision: task.revision || undefined,
    base: task.base,
    replaces: task.replaces,
    milestone: task.milestone,
    concerns: task.concerns,
    source: task.source,
    design: task.design,
    envNotes: task.envNotes,
    repairTurns: task.repairTurns,
    turnMinutes: task.turnMinutes,
    advisory: task.advisory,
    fixes: task.fixes,
    simpleUpscope: task.simpleUpscope,
    onHold: task.onHold,
    deferred: task.deferred,
  };
  const front = {
    slug: task.slug,
    title: task.title,
    ...(task.type === undefined
      ? { kind: task.kind, flow: task.flow }
      : { type: task.type }),
    deps: task.deps,
    ...Object.fromEntries(Object.entries(optional).filter(isStated)),
  };
  return `---\n${yaml.stringify(front).trimEnd()}\n---\n\n${task.body.trim()}\n`;
}
