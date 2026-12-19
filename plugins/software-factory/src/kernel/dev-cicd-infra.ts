/**
 * Infrastructure classification for a focused CI/CD confirmation re-run:
 * why a re-run produced no verdict at all (the runner could not start, its
 * cleanup/settlement stayed unresolved, or it exited 126/127), kept apart
 * from any real red the run also produced.
 */
import type { ProcessResult } from "../core/proc.js";
import { deadlineExpiredError } from "./dev-cicd-deadline.js";
import type {
  ConfirmationDeadline,
  DevPipelineError,
} from "./dev-cicd-types.js";
import type { CicdConcernKind } from "./types/outcome.js";

/** Characters of a red run's tail kept in the record summary. */
const DETAIL_CHARS = 600;
/** A runner output line naming an infrastructure failure rather than a test verdict. */
const INFRA_LINE = /slot wait exceeded|slot refusal|settlement unresolved/i;

/** The non-empty output lines of a run (stderr, else stdout). */
function outputLines(result: ProcessResult): string[] {
  const text = result.stderr.trim() || result.stdout.trim();
  if (!text) return [];
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** The last few lines, capped for the record summary. */
function tailDetail(lines: readonly string[]): string {
  const detail = lines.slice(-4).join(" | ");
  return detail.length > DETAIL_CHARS
    ? `${detail.slice(0, DETAIL_CHARS)}…`
    : detail;
}

/** The last few non-empty output lines, capped for the record summary. */
export function failureDetail(result: ProcessResult): string {
  const lines = outputLines(result);
  return lines.length > 0 ? tailDetail(lines) : `exit ${result.code}`;
}

/**
 * Why a re-run could not produce a verdict at all, when the runner failed
 * infrastructurally (it could not start, its cleanup/settlement stayed
 * unresolved, or it exited 126/127). A red tail, when the run also went
 * red, is appended separately so the infra cause does not hide it.
 */
function runnerInfrastructureCause(result: ProcessResult): string | undefined {
  const lines = outputLines(result);
  let cause: string | undefined;
  if (result.spawnFailed) {
    const spawnDetail =
      typeof result.spawnFailed === "string"
        ? result.spawnFailed
        : tailDetail(lines) || `exit ${result.code}`;
    cause = `the runner could not start: ${spawnDetail}`;
  } else if (result.cleanupUnresolved) {
    cause = result.cleanupUnresolved;
  } else if (result.code === 126 || result.code === 127) {
    cause =
      [...lines].reverse().find((line) => INFRA_LINE.test(line)) ??
      `exit ${result.code}`;
  }
  if (cause === undefined) return undefined;
  if (result.code !== 0 && !result.timedOut && !result.aborted) {
    const redDetail = tailDetail(
      lines.filter((line) => !INFRA_LINE.test(line)),
    );
    if (redDetail && !cause.endsWith(redDetail)) {
      cause += `; the re-run was also red: ${redDetail}`;
    }
  }
  return cause;
}

/**
 * The advisory error for an infrastructurally failed re-run, when the wall
 * also crossed its cause rides beside the deadline expiry. Undefined when
 * the run produced a verdict the kind policy may judge.
 */
export function runnerInfrastructureError(
  kind: CicdConcernKind,
  label: string,
  result: ProcessResult,
  deadline: ConfirmationDeadline,
): DevPipelineError | undefined {
  const cause = runnerInfrastructureCause(result);
  if (cause === undefined) return undefined;
  const expiredSuffix =
    Date.now() >= deadline.expiresAtMs
      ? `; ${deadlineExpiredError(kind, deadline, `the re-run of ${label} finished`).error}`
      : "";
  return {
    error: `${kind} concern re-run could not run: ${cause}${expiredSuffix}`,
    couldNotStart: true,
  };
}
