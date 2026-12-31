import { resolveTaskConcernKinds } from "../../follow-up-review.js";
import { concernProvenance } from "../../mailbox.js";
import { parseTaskFile } from "../../tasks.js";
import type {
  State,
  StepRecord,
  TaskFile,
  TaskTypeDefinition,
} from "../../types.js";
import { foldBriefFindings, foldEditFindings } from "../concern-fold.js";
import { pmRuleFinding } from "../rules.js";
import type { ConcernWrites } from "./concern-funnel-types.js";
import type { RunningSlugs } from "../types.js";

function parsedTask(
  text: string | undefined,
  slug: string,
  taskTypes: Record<string, TaskTypeDefinition> | undefined,
): TaskFile | undefined {
  if (text === undefined) return undefined;
  try {
    return parseTaskFile(text, slug, taskTypes);
  } catch {
    return undefined;
  }
}

interface WriteInput {
  iteration: number;
  state: State;
  before: ReadonlyMap<string, string>;
  tasks: readonly TaskFile[];
  /** Concern keys this turn judges and the debt ids it may own. */
  keys: ReadonlySet<string>;
  /** The listed concerns' texts, by key; a folded key's brief must carry its text. */
  texts?: ReadonlyMap<string, string>;
  /** Slugs running right now; a fold into one is rejected even though its snapshot status still reads ready. */
  running?: RunningSlugs;
  /** Folds whose previous text is unknown here; the fold-only check skips them. */
  unreadFolds?: ReadonlySet<string>;
  /** Records used to validate `simpleUpscope` against concern kind and chain. */
  records?: readonly StepRecord[];
  taskTypes: Record<string, TaskTypeDefinition> | undefined;
}

/** A new task filed under this turn's provenance: milestone, cited concern, and valid simpleUpscope. */
function filedFindings(
  task: TaskFile,
  gained: readonly string[],
  input: WriteInput,
): string[] {
  const findings: string[] = [];
  if (task.milestone === undefined) {
    findings.push(
      pmRuleFinding(
        "concern-filed",
        `concern follow-up "${task.slug}" names no milestone; file it under the plan milestone whose direction it serves, or forward the concern`,
      ),
    );
  }
  if (gained.length === 0) {
    findings.push(
      pmRuleFinding(
        "concern-filed",
        `concern follow-up "${task.slug}" cites no concern; list the concern key in "concerns:"`,
      ),
    );
  }
  if (task.simpleUpscope === true && input.records !== undefined) {
    const info = resolveTaskConcernKinds(task, input.tasks, input.records);
    if (!info.hasKnown || !info.allUpscope) {
      findings.push(
        pmRuleFinding(
          "concern-filed",
          `concern follow-up "${task.slug}" sets simpleUpscope: true, which is only valid for an upscope concern`,
        ),
      );
    } else if (info.anySecondUpscope) {
      findings.push(
        pmRuleFinding(
          "concern-filed",
          `concern follow-up "${task.slug}" sets simpleUpscope: true on a second upscope in one chain; remove simpleUpscope so the plan checker reviews it`,
        ),
      );
    }
  }
  return findings;
}

/** Why a fold target is refused, or undefined when it may take the fold. */
function foldTargetFinding(
  input: WriteInput,
  task: TaskFile,
): string | undefined {
  if (input.running?.has(task.slug)) {
    return pmRuleFinding(
      "fold-pending",
      `task "${task.slug}" is running; a concern folds only into a pending or ready task that has not started`,
    );
  }
  if (input.state.tasks[task.slug]?.started === true) {
    return pmRuleFinding(
      "fold-pending",
      `task "${task.slug}" has started; a concern folds only into a pending or ready task that has not started`,
    );
  }
  const status = input.state.tasks[task.slug]?.status;
  if (status !== "pending" && status !== "ready") {
    return pmRuleFinding(
      "fold-pending",
      `task "${task.slug}" is ${status ?? "unknown"}; a concern folds only into a pending or ready task that has not started`,
    );
  }
  return undefined;
}

/**
 * Checks the task files a concerns turn wrote against the funnel's rules: a
 * follow-up carries `source: concern: <iteration>`, names its milestone and
 * cites the concern it files; a fold lands only in a task that has not
 * started (running counts as started) and only adds its concern keys and
 * brief text, never re-deriving the task; every key a task gains names an
 * open concern or a debt id; a task gaining a concern key carries its text
 * with the validity ask in its brief.
 */
export function concernWrites(input: WriteInput): ConcernWrites {
  const writes: ConcernWrites = {
    filed: new Set(),
    folded: new Set(),
    findings: [],
  };
  for (const task of input.tasks) {
    const original = input.before.get(task.slug);
    const beforeTask = parsedTask(original, task.slug, input.taskTypes);
    const had = beforeTask?.concerns ?? [];
    const gained = (task.concerns ?? []).filter((key) => !had.includes(key));
    if (original === undefined) {
      if (concernProvenance(task.source) === String(input.iteration)) {
        writes.filed.add(task.slug);
        writes.findings.push(...filedFindings(task, gained, input));
      }
    } else if (gained.length > 0) {
      writes.folded.add(task.slug);
      const finding = foldTargetFinding(input, task);
      if (finding) writes.findings.push(finding);
      if (beforeTask && !input.unreadFolds?.has(task.slug)) {
        writes.findings.push(...foldEditFindings(task.slug, beforeTask, task));
      }
    }
    for (const key of gained.filter((gain) => !input.keys.has(gain))) {
      writes.findings.push(
        pmRuleFinding(
          "concern-key",
          `task "${task.slug}" cites "${key}", which is neither an open concern nor a debt id; cite a listed key`,
        ),
      );
    }
    writes.findings.push(
      ...foldBriefFindings(
        task.slug,
        task.body,
        gained,
        input.texts ?? new Map(),
      ),
    );
  }
  return writes;
}
