/** The standalone upscope escalation: what the same-launch architect pack carries. */

import type { ConsultContext } from "../boundary-types.js";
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

/** The standalone upscope park the same-launch boundary admits: kept branch, head, answer and concerns. */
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
    `- class: ${escalation.class} (rewritten by this park)`,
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
    lines.push(
      `  - [${concern.calibration}/${concern.kind}] ${concern.text}${evidence}${dismissed}`,
    );
  }
}

/**
 * The standalone upscope park this iteration put before the architect: the
 * last agent's branch, head, answer and concerns. Only the same iteration
 * qualifies, so a later launch's pack never replays a settled escalation.
 */
export function upscopeEscalation(
  context: ConsultContext,
): UpscopeEscalation | undefined {
  const park = context.records
    .filter(
      (record) =>
        record.iteration === context.iteration &&
        record.step === "park" &&
        record.endedAt &&
        record.slug !== undefined &&
        record.cause?.kind === "upscope",
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
  const slug = park?.slug;
  if (slug === undefined) return undefined;
  const lastAgent = context.records
    .filter(
      (record) =>
        record.slug === slug &&
        record.actor === "agent" &&
        record.endedAt &&
        record.outcome !== undefined,
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
  const head = lastAgent?.commit ?? context.state.tasks[slug]?.commit;
  return {
    slug,
    class: "bigger",
    branch: taskBranchName(context.runtime, slug),
    worktree: taskWorktreesRoot(context.runtime, slug),
    ...(head ? { head } : {}),
    summary:
      lastAgent?.outcome?.summary ??
      park?.cause?.detail ??
      "no summary recorded",
    concerns: lastAgent?.outcome?.concerns ?? [],
  };
}
