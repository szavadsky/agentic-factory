import type { CheckResult } from "../core/checks/types.js";
import { fingerprintText } from "../core/fingerprint.js";
import { GitError, git } from "../core/git/exec.js";
import { readGoalFile } from "./store.js";
import { builtinPrompts } from "./prompts.js";
import type { PromptLibrary } from "./prompts.js";
import type { ArtifactStore, StepRecord } from "./types.js";
import type { SpikeFindingDetail, SpikeReportTarget } from "./record-types.js";
export type {
  SpikeFindingDetail,
  SpikeReportTarget,
} from "./record-types.js";

/** Check name a spike's task gates carry for its report. */
export const SPIKE_REPORT_CHECK = "spike-report";

/** Where a spike commits its finding: the one destination the finding has. */
export function spikeReportPath(slug: string): string {
  return `.factory/spikes/${slug}.md`;
}

/** What `git show <commit>:<path>` prints when the path is not in the commit's tree. */
const ABSENT_FROM_TREE = /does not exist in|exists on disk, but not in/;

/** The finish record's reference to the one copy: `<commit>:<report path>`. */
export function spikeReportRef(commit: string, slug: string): string {
  return `${commit}:${spikeReportPath(slug)}`;
}

/**
 * The report text a commit carries at the spike path, read from the repo that
 * owns the commit (never the artifact dir, which is no repo under a folder
 * backend), or null when that tree
 * does not carry it. Any other git failure throws; it is not a verdict on the
 * spike.
 */
export async function committedSpikeReport(
  repoDir: string,
  ref: string,
): Promise<string | null> {
  const shown = await git(repoDir, ["show", ref], {
    allowFail: true,
    stripNewline: false,
  });
  if (shown.code !== 0) {
    if (ABSENT_FROM_TREE.test(shown.stderr)) return null;
    throw new GitError(`show ${ref}`, shown.code, shown.stderr, shown.stdout);
  }
  return shown.stdout;
}

/**
 * A spike's finding: the report its finish record references, read from that
 * commit's repo (reportRepo first, falling back to repoDir for legacy records);
 * else a legacy `finish/` copy; else the implement outcome's summary for a
 * legacy spike that sealed none. Whenever the finish record named a ref,
 * `report`/`reportRepo` carry that sealed reference and `reportResolved` is
 * false unless a non-empty committed report actually resolved, so a pack
 * index can point at the sealed copy even when the report file is absent
 * from the checkout being read or a fallback supplied the finding.
 */
export async function spikeFindingDetail(
  store: ArtifactStore,
  repoDir: string,
  records: StepRecord[],
  slug: string,
): Promise<SpikeFindingDetail> {
  const finish = records
    .filter(
      (record) =>
        record.slug === slug && record.step === "finish" && record.report,
    )
    .sort((a, b) => b.seq - a.seq)[0];
  const sealed =
    finish !== undefined && finish.report !== undefined
      ? {
          report: finish.report,
          reportRepo: finish.reportRepo ?? repoDir,
          reportResolved: false,
        }
      : undefined;
  if (finish !== undefined && finish.report !== undefined) {
    const report = await committedSpikeReport(
      finish.reportRepo ?? repoDir,
      finish.report,
    );
    if (report !== null) {
      const finding = report.trim();
      return {
        finding,
        ...sealed,
        ...(finding ? { reportResolved: true } : {}),
      };
    }
  }
  const legacy = await legacySpikeReport(store, slug);
  if (legacy !== null) return { finding: legacy.trim(), ...sealed };
  const own = records
    .filter((record) => record.slug === slug && record.outcome)
    .sort((a, b) => b.seq - a.seq);
  const outcome =
    own.find((record) => record.step === "implement")?.outcome ??
    own[0]?.outcome;
  return { finding: outcome?.summary || undefined, ...sealed };
}

export async function spikeFinding(
  store: ArtifactStore,
  repoDir: string,
  records: StepRecord[],
  slug: string,
): Promise<string | undefined> {
  return (await spikeFindingDetail(store, repoDir, records, slug)).finding;
}

/**
 * A pre-canonical spike's sealed copy under `finish/`; null when it has none.
 * New finishes never write one, so this reads history, not a fallback target.
 */
async function legacySpikeReport(
  store: ArtifactStore,
  slug: string,
): Promise<string | null> {
  return readGoalFile(store.goalDir, `finish/${slug}/report.md`);
}

/**
 * The spike's report as a synthetic gate: red unless a target commit carries a
 * non-blank file at the report path. It reads each commit's tree, never the
 * working directory, so an uncommitted report cannot pass. Any git failure
 * other than an absent path throws; it is not a verdict on the spike.
 */
export function checkSpikeReport(
  worktree: string,
  slug: string,
  commit: string,
  prompts?: PromptLibrary,
): Promise<CheckResult>;
export function checkSpikeReport(
  targets: readonly SpikeReportTarget[],
  slug: string,
  prompts?: PromptLibrary,
): Promise<CheckResult>;
export async function checkSpikeReport(
  worktreeOrTargets: string | readonly SpikeReportTarget[],
  slug: string,
  commitOrPrompts?: string | PromptLibrary,
  prompts: PromptLibrary = builtinPrompts(),
): Promise<CheckResult> {
  const targets =
    typeof worktreeOrTargets === "string"
      ? [{ worktree: worktreeOrTargets, commit: commitOrPrompts as string }]
      : worktreeOrTargets;
  const promptLibrary =
    typeof worktreeOrTargets === "string"
      ? prompts
      : ((commitOrPrompts as PromptLibrary | undefined) ?? builtinPrompts());
  const reportPath = spikeReportPath(slug);
  let sawBlank = false;
  let found = false;
  for (const { worktree, commit } of targets) {
    const report = await committedSpikeReport(
      worktree,
      spikeReportRef(commit, slug),
    );
    if (report === null) continue;
    if (report.trim() !== "") {
      found = true;
      break;
    }
    sawBlank = true;
  }
  const problem = found
    ? undefined
    : sawBlank
      ? "report is blank"
      : "no report committed";
  const summary = problem ? `${problem} at ${reportPath}` : "pass";
  return {
    name: SPIKE_REPORT_CHECK,
    ok: problem === undefined,
    summary,
    output: problem
      ? promptLibrary
          .render("spike-report-gate", { summary, report_path: reportPath })
          .trimEnd()
      : "",
    fingerprint: fingerprintText(`${SPIKE_REPORT_CHECK}:${summary}`, {
      lowercase: false,
    }),
  };
}
