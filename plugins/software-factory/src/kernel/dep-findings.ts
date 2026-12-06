import { milestoneMembers } from "./derive/shared.js";
import { spikeFinding } from "./spike-report.js";
import type { ArtifactStore, StepRecord, TaskFile } from "./types.js";

/**
 * The findings of a task's finished knowledge deps (spike-kind, so poc,
 * spike and fact-finder), one `- <slug>: <finding>` line each, so a dependent
 * implement turn reads what its exploration chain found. Milestone deps
 * contribute their spike members' findings. Empty when no dep is a knowledge
 * task with a finding.
 */
export async function depFindingsText(
  store: ArtifactStore,
  repoDir: string,
  records: StepRecord[],
  task: TaskFile,
  tasks: readonly TaskFile[],
): Promise<string> {
  const bySlug = new Map(tasks.map((candidate) => [candidate.slug, candidate]));
  const members = milestoneMembers(tasks);
  const spikes = new Set<string>();
  for (const dep of [...new Set(task.deps)].sort()) {
    const depTask = bySlug.get(dep);
    if (depTask) {
      if (depTask.kind === "spike") spikes.add(dep);
    } else {
      for (const member of members.get(dep) ?? []) {
        if (bySlug.get(member)?.kind === "spike") spikes.add(member);
      }
    }
  }
  const lines: string[] = [];
  for (const slug of [...spikes].sort()) {
    const finding = await spikeFinding(store, repoDir, records, slug);
    if (finding) lines.push(`- ${slug}: ${finding}`);
  }
  return lines.join("\n");
}
