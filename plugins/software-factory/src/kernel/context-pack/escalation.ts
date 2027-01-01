/** The standalone upscope escalation: what an architect pack carries for an unconsumed upscope raise. */

import type { ConsultContext } from "../boundary-types.js";
import { outcomeUpscope } from "../output-kind.js";
import { taskBranchName, taskWorktreesRoot } from "../worktree.js";
import { SECTION_HEADINGS } from "./append.js";
import type {
  ContextPackInput,
  PackSection,
  UpscopeEscalation,
} from "./types.js";

/** Keep the escalation section whole: the reason this consult exists must not collapse. */
export function withEscalationSection(
  sections: readonly PackSection[],
  escalation: boolean,
): readonly PackSection[] {
  return escalation && !sections.includes("escalation")
    ? [...sections, "escalation"]
    : sections;
}

/** The upscope escalation the boundary admits: kept branch, head, answer and concerns. */
export function appendEscalation(
  lines: string[],
  input: ContextPackInput,
): void {
  const escalation = input.escalation;
  if (!escalation) return;
  lines.push(
    "",
    SECTION_HEADINGS.escalation,
    `- task: ${escalation.slug}`,
    `- class: ${escalation.class}`,
    `- upscope: yes`,
    `- summary: ${escalation.summary}`,
    `- branch: ${escalation.branch}`,
    `- worktree: ${escalation.worktree}`,
    `- head: ${escalation.head ?? "not recorded"}`,
  );
  if (escalation.concerns.length === 0) {
    lines.push("- concerns: none");
    return;
  }
  lines.push("- concerns:");
  for (const concern of escalation.concerns) {
    const evidence = concern.evidence ? ` (${concern.evidence})` : "";
    const dismissed = concern.dismiss ? ` (dismissed: ${concern.dismiss})` : "";
    lines.push(`  - [${concern.kind}] ${concern.text}${evidence}${dismissed}`);
  }
}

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
