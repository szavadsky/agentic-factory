import type { StepEnv } from "../../acceptance/types.js";
import { milestoneMembers } from "../../derive/shared.js";
import { parseTaskFile } from "../../tasks.js";
import type {
  KernelRuntime,
  PlanCheckFollowUp,
  PlanCheckRouteEntry,
  State,
  TaskFile,
  TaskTypeDefinition,
} from "../../types.js";
import { pmRuleFinding } from "../rules.js";

interface DepFix {
  depFixed: Set<string>;
  findings: string[];
}

/**
 * A missing-dep follow-up may drop its dead deps from its own slug: the one
 * edit besides an amend a plan-check turn may make.
 */
export function depFixFindings(
  runtime: StepEnv,
  opts: { iteration: number; state: State },
  taskSnapshot: Map<string, string>,
  texts: Map<string, string>,
  followUpOf: ReadonlyMap<string, PlanCheckFollowUp>,
): DepFix {
  const depFixed = new Set<string>();
  const findings: string[] = [];
  const milestones = milestoneMembers(
    [...taskSnapshot].flatMap(([slug, text]) => {
      try {
        return [parseTaskFile(text, slug, runtime.configs.process.taskTypes)];
      } catch {
        return [];
      }
    }),
  );
  const isLive = (dep: string): boolean => {
    if (taskSnapshot.has(dep)) {
      return opts.state.tasks[dep]?.status !== "cancelled";
    }
    const members = milestones.get(dep);
    return (
      members !== undefined &&
      members.some((member) => opts.state.tasks[member]?.status !== "cancelled")
    );
  };
  for (const [slug, original] of taskSnapshot) {
    const now = texts.get(slug);
    if (now === undefined || now === original) continue;
    const followUp = followUpOf.get(slug);
    if (
      followUp?.kind !== "missing-dep" ||
      !onlyDepsChanged(original, now, slug, runtime.configs.process.taskTypes)
    ) {
      continue;
    }
    const before = parseTaskFile(
      original,
      slug,
      runtime.configs.process.taskTypes,
    );
    const after = parseTaskFile(now, slug, runtime.configs.process.taskTypes);
    const dropped = before.deps.filter((dep) => !after.deps.includes(dep));
    const added = after.deps.filter((dep) => !before.deps.includes(dep));
    if (added.length > 0) {
      findings.push(
        pmRuleFinding(
          "dep-fix",
          `task "${slug}" adds dependencies (${added.join(", ")}); a missing-dep follow-up drops dead deps only`,
        ),
      );
      continue;
    }
    const live = dropped.filter((dep) => isLive(dep));
    if (live.length > 0) {
      findings.push(
        pmRuleFinding(
          "dep-fix",
          `task "${slug}" drops live dependencies (${live.join(", ")}); only deps on missing or cancelled tasks or milestones go`,
        ),
      );
      continue;
    }
    depFixed.add(slug);
  }
  return { depFixed, findings };
}

/** A leave route writes nothing whatever the checker asked for. */

/**
 * A missing-dep follow-up may also write the dead dep as a new task carrying
 * its name; that task claims the blocked slug it unblocks.
 */
export function depRewriteFindings(
  created: readonly string[],
  followUps: readonly PlanCheckFollowUp[],
  actionOf: ReadonlyMap<string, PlanCheckRouteEntry["action"]>,
  credits: Map<string, string[]>,
): { depRewrites: Set<string>; findings: string[] } {
  const depRewrites = new Set<string>();
  const findings: string[] = [];
  for (const slug of created) {
    const depClaim = followUps.find(
      (item) => item.kind === "missing-dep" && item.dep === slug,
    );
    if (!depClaim) continue;
    depRewrites.add(slug);
    if (actionOf.get(depClaim.slug) !== "continue") {
      findings.push(
        pmRuleFinding(
          "dep-rewrite",
          `new task "${slug}" rewrites the dead dep of "${depClaim.slug}", which was left for the architect`,
        ),
      );
      continue;
    }
    addCredit(credits, depClaim.slug, slug);
  }
  return { depRewrites, findings };
}

export function addCredit(
  credits: Map<string, string[]>,
  slug: string,
  by: string,
): void {
  const list = credits.get(slug) ?? [];
  list.push(by);
  credits.set(slug, list);
}

/** A task file's dependency list apart from every other parsed field; undefined when it does not parse. */
export function splitDeps(
  text: string,
  slug: string,
  taskTypes: Record<string, TaskTypeDefinition> | undefined,
): { deps: string[]; rest: Omit<TaskFile, "deps"> } | undefined {
  try {
    const { deps, ...rest } = parseTaskFile(text, slug, taskTypes);
    return { deps, rest };
  } catch {
    return undefined;
  }
}

export function sameDeps(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((dep, index) => dep === sortedB[index]);
}

/**
 * Whether two task texts differ only in their dependency list; shared with the derive baseline, which advances a deps-only application without a revision bump. An unparseable side is never deps-only.
 */
export function onlyDepsChanged(
  before: string,
  after: string,
  slug: string,
  taskTypes: Record<string, TaskTypeDefinition> | undefined,
): boolean {
  const old = splitDeps(before, slug, taskTypes);
  const next = splitDeps(after, slug, taskTypes);
  return (
    old !== undefined &&
    next !== undefined &&
    JSON.stringify(old.rest) === JSON.stringify(next.rest) &&
    !sameDeps(old.deps, next.deps)
  );
}
