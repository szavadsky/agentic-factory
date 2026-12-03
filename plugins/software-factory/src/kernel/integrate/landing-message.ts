/**
 * Resolves the landing squash commit message for a task landing.
 */

import { changeSummaryOf } from "../change-summary.js";
import { renderCommitMessage } from "../commit-message.js";
import { DEFAULT_FLOWS } from "../derive-task.js";
import type { KernelRuntime, StepRecord, TaskFile } from "../types.js";

/**
 * Renders the manifest repo's `commitMessageTemplate` once for a landing, or
 * returns `factory: merge <slug>` when no template is configured.
 */
export async function landingCommitMessage(
  runtime: KernelRuntime,
  task: TaskFile,
  records?: readonly StepRecord[],
): Promise<string> {
  const template = runtime.configs.repo.commitMessageTemplate;
  if (template === undefined) {
    return `factory: merge ${task.slug}`;
  }
  const flows = runtime.configs.process.flows;
  const flow = flows[task.flow] ??
    DEFAULT_FLOWS[task.flow] ??
    DEFAULT_FLOWS["implement-review"] ?? { steps: [] };
  const taskRecords = records ?? (await runtime.store.listRecords());
  return renderCommitMessage(template, {
    taskSlug: task.slug,
    taskShortDescription: task.title,
    shortAgenticDescriptionOfChanges: changeSummaryOf(
      taskRecords,
      task.slug,
      flow,
    ),
    relatedIntentSlugs: task.relatedIntentSlugs,
  });
}
