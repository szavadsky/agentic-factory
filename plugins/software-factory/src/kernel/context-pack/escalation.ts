/** The standalone upscope escalation: what an architect pack carries for an unconsumed upscope raise. */

import type { ConsultContext } from "../boundary-types.js";
import { outcomeUpscope } from "../output-kind.js";
import { taskBranchName, taskWorktreesRoot } from "../worktree.js";
import type { UpscopeEscalation } from "./types.js";

/**
 * The upscope raise still before the architect: the last unconsumed raise's
 * branch, head, answer and concerns. There is no same-iteration or front-only
 * filter, so a raise in iteration N reaches a consult in N+1 until an architect
 * decision consumes it.
 */
export function upscopeEscalation(
  context: ConsultContext,
): UpscopeEscalation | undefined {
  const raise = context.records
    .filter(
      (record) =>
        record.slug !== undefined &&
        record.endedAt &&
        (record.cause?.kind === "upscope" ||
          outcomeUpscope(record.outcome) !== undefined),
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
  if (raise === undefined) return undefined;
  const slug = raise.slug;
  if (slug === undefined) return undefined;
  const consumed = context.records.some(
    (record) =>
      record.step === "architect" &&
      record.actor === "agent" &&
      record.outcome?.decision !== undefined &&
      record.seq > raise.seq,
  );
  if (consumed) return undefined;
  const lastAgent =
    raise.outcome !== undefined
      ? raise
      : context.records
          .filter(
            (record) =>
              record.slug === slug &&
              record.actor === "agent" &&
              record.endedAt &&
              record.outcome !== undefined,
          )
          .sort((a, b) => a.seq - b.seq)
          .at(-1);
  const head =
    lastAgent?.commit ?? raise.commit ?? context.state.tasks[slug]?.commit;
  return {
    slug,
    class: "bigger",
    branch: taskBranchName(context.runtime, slug),
    worktree: taskWorktreesRoot(context.runtime, slug),
    ...(head ? { head } : {}),
    summary:
      raise.outcome?.summary ??
      raise.cause?.detail ??
      lastAgent?.outcome?.summary ??
      "no summary recorded",
    concerns: lastAgent?.outcome?.concerns ?? [],
  };
}
