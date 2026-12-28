/** Evidence identity helpers shared by every gate comparison. */

import { tmpdir } from "node:os";

import { escapeRegExp } from "../core/text.js";
import { fileUriToPath, isWindowsPath } from "../core/checks/paths.js";
import type { CheckResult } from "../core/checks/types.js";

/** A POSIX absolute path; its prefix is a run root, never part of the failure. */
const ABSOLUTE_PATH = /(?<![\w:/])\/(?:[^\s:'"()/]+\/)+[^\s:'"()/]+/g;
/** A Windows absolute path; its drive or share prefix is not identity either. */
const WINDOWS_PATH =
  /(?<![\w:/])[A-Za-z]:[\\/](?:[^\s:'"()\\/]+[\\/])*[^\s:'"()\\/]+/g;
const FILE_URL = /file:\/\/[^\s'"()<>]+/gi;
/** Stateless membership tests (`/g` makes `.test` stateful). */
const ABSOLUTE_PATH_TEST = new RegExp(ABSOLUTE_PATH.source);
const WINDOWS_PATH_TEST = new RegExp(WINDOWS_PATH.source);

function normaliseFileUrls(line: string): string {
  return line.replace(FILE_URL, (match) => fileUriToPath(match) ?? match);
}

/** Every spelling of a root the gate shell may print: native, slash and MSYS forms. */
function rootVariants(prefix: string): Set<string> {
  const variants = new Set([prefix]);
  if (prefix.includes("\\")) variants.add(prefix.replaceAll("\\", "/"));
  if (/^[A-Za-z]:/.test(prefix) && prefix.includes("/"))
    variants.add(prefix.replaceAll("/", "\\"));
  if (prefix.startsWith("//") && !prefix.includes("\\"))
    variants.add(prefix.replaceAll("/", "\\"));
  // A Windows gate shell prints MSYS paths while recorded roots are Windows
  // paths, so without these variants the same failure mints a new identity
  // per root (gate-findings adjudication false-new).
  if (/^[A-Za-z]:[\\/]/.test(prefix) || /^[A-Za-z]:$/.test(prefix)) {
    const slashPrefix = prefix.replaceAll("\\", "/");
    // Drive-mount form: `C:/wt` is printed by Git-Bash as `/c/wt`.
    variants.add(
      `/${slashPrefix.charAt(0).toLowerCase()}${slashPrefix.slice(2)}`,
    );
    // A cwd under the temp dir is printed by Git sh `pwd` as `/tmp/...`,
    // with the remainder below the temp dir preserved.
    for (const tempSlash of tempRootSlash()) {
      const rest = msysTempRest(slashPrefix, tempSlash);
      if (rest !== undefined) variants.add(`/tmp${rest}`);
    }
  }
  return variants;
}

/** The temp dirs whose MSYS spelling Git sh prints as `/tmp`. */
function tempRootSlash(): string[] {
  const raw = [
    process.env.TMPDIR || process.env.TEMP || process.env.TMP,
    process.env.TEMP,
    process.env.TMP,
    tmpdir(),
  ];
  const out: string[] = [];
  for (const tempRaw of raw) {
    if (!tempRaw) continue;
    const tempSlash = tempRaw.replaceAll("\\", "/").replace(/\/+$/, "");
    if (tempSlash) out.push(tempSlash);
  }
  return out;
}

/** The remainder below a temp dir, when the root sits under one. */
function msysTempRest(
  slashPrefix: string,
  tempSlash: string,
): string | undefined {
  const head = slashPrefix.slice(0, tempSlash.length);
  if (head.toLowerCase() !== tempSlash.toLowerCase()) return undefined;
  const rest = slashPrefix.slice(tempSlash.length);
  return rest === "" || rest.startsWith("/") ? rest : undefined;
}

/**
 * The task worktree, the baseline scratch worktree, the gate export temp dir
 * and every declared gate scratch all print absolute paths with a different
 * prefix, so a failure seen from one root must not look new from another.
 * Replacing only the roots its caller knows keeps the directories below the
 * root, so two failures that differ only there stay distinct. Paths outside
 * every known root are left as printed: preserving their directories keeps
 * operator-facing display lossless and stops unrelated paths sharing a
 * basename from colliding in identity. Producers must carry every root they
 * create.
 */
export function normaliseRoots(line: string, roots: readonly string[]): string {
  // Ends in a word character so later root patterns cannot re-match inside an
  // already-normalised path.
  const rootToken = "\u0000root";
  // Already-normalised output is stored capped, so the signature reader meets
  // `<root>` again: protect it from root replacement.
  let normalised = normaliseFileUrls(line.replaceAll("<root>", rootToken));
  for (const root of [...roots].sort((a, b) => b.length - a.length)) {
    const prefix = root.replace(/[\\/]+$/, "");
    if (!prefix) continue;
    for (const variant of rootVariants(prefix)) {
      const flags = isWindowsPath(variant) ? "gi" : "g";
      const pattern = new RegExp(
        `(?<![\\w./\\\\-])${escapeRegExp(variant)}(?=[\\\\/]|$)`,
        flags,
      );
      normalised = normalised.replace(pattern, rootToken);
    }
  }
  const rootPath = new RegExp(`${escapeRegExp(rootToken)}([^\\s:'"()]*)`, "g");
  return normalised
    .replace(
      rootPath,
      (_, rest: string) => `${rootToken}${rest.replaceAll("\\", "/")}`,
    )
    .replaceAll(rootToken, "<root>");
}

/** A red the task is shown but never charged: an advisory gate or task. */
export function isAdvisoryCheck(check: CheckResult): boolean {
  return check.advisory === true;
}

export function isInfraCheck(check: CheckResult): boolean {
  const details = check.details;
  if (typeof details === "object" && details !== null) {
    const record = details as { kind?: unknown; verdict?: unknown };
    if (record.verdict === "red") return false;
    if (record.kind === "infra") return true;
  }
  // A missing gate runner reports `exit 127` with no details at all (00801),
  // and lease wait timeouts are kernel-owned too: a failing task cannot forge
  // the summary, so the shell's cannot-execute codes and lease wait timeouts
  // are infra evidence on their own.
  return (
    !check.ok && /(?:exit 12[67]|lease wait timed out)/.test(check.summary)
  );
}

export function gateCleanupCause(check: CheckResult): string | undefined {
  const details = check.details;
  if (typeof details !== "object" || details === null) return undefined;
  const cleanup = (details as { cleanup?: unknown }).cleanup;
  if (typeof cleanup !== "object" || cleanup === null) return undefined;
  const cause = (cleanup as { cause?: unknown }).cause;
  return typeof cause === "string" ? cause : undefined;
}

export function isCleanupUnresolved(check: CheckResult): boolean {
  return gateCleanupCause(check) !== undefined;
}

/**
 * A red check recorded before run roots were stored whose output prints an
 * absolute path: without roots its path stays absolute while current runs keep
 * the tail below their known root, so it must never contribute inherited red.
 * `checkBase` re-runs a baseline containing one instead of reusing it. Outputs
 * without absolute paths (reason lines, relative diagnostics, silent) match
 * the same with or without roots and stay usable.
 */
export function isStaleGateCheck(check: CheckResult): boolean {
  if (check.ok || isInfraCheck(check)) return false;
  const details = check.details;
  if (
    typeof details === "object" &&
    details !== null &&
    Array.isArray((details as { roots?: unknown }).roots)
  )
    return false;
  return (
    ABSOLUTE_PATH_TEST.test(check.output) ||
    WINDOWS_PATH_TEST.test(check.output)
  );
}

function detailRecord(details: unknown): Record<string, unknown> | undefined {
  return typeof details === "object" && details !== null
    ? (details as Record<string, unknown>)
    : undefined;
}

/** Report, regex or legacy JUnit errors: identity independent of the console stream. */
function hasStructuredErrorIdentity(record: Record<string, unknown>): boolean {
  const findings = record.findings;
  if (Array.isArray(findings)) {
    return findings.some((finding) => {
      if (typeof finding !== "object" || finding === null) return false;
      const item = finding as { tool?: unknown; severity?: unknown };
      return item.tool !== "log" && item.severity === "error";
    });
  }
  const junit = record.junit;
  if (typeof junit !== "object" || junit === null) return false;
  const parsed = junit as { cases?: unknown; suiteFailed?: unknown };
  return (
    parsed.suiteFailed === true ||
    (Array.isArray(parsed.cases) &&
      parsed.cases.some(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          (item as { status?: unknown }).status === "fail",
      ))
  );
}

function positiveNumber(value: unknown): number {
  return typeof value === "number" && value > 0 ? value : 0;
}

function droppedErrors(record: Record<string, unknown>): number {
  const overflow = record.findingOverflow;
  if (typeof overflow !== "object" || overflow === null) return 0;
  return positiveNumber(
    (overflow as { droppedErrors?: unknown }).droppedErrors,
  );
}

/**
 * A check whose recorded failure identity is incomplete: a lost stream, a
 * finding cap that dropped errors, or a legacy red whose recorded tail cannot
 * prove the complete log was kept. Such a check must never be inherited on a
 * matching tail; its comparison re-runs the gate for fresh evidence instead.
 */
export function isIncompleteGateEvidence(check: CheckResult): boolean {
  if (check.ok || isInfraCheck(check)) return false;
  const record = detailRecord(check.details);
  if (record === undefined) return true;
  if (record.identityIncomplete === true) return true;
  // Only a record written with the complete-evidence capture (which always
  // stamps findingSource) can vouch that its findings are normalised and its
  // stream lines are the whole log.
  if (typeof record.findingSource !== "string") return true;
  // A report or declared pattern names its failures independently of the
  // console stream; only dropped error identities make that incomplete.
  if (hasStructuredErrorIdentity(record)) return droppedErrors(record) > 0;
  if (positiveNumber(record.captureDroppedBytes) > 0) return true;
  // Captured diagnostic lines are the complete identity evidence behind the
  // display cut.
  if (Array.isArray(record.evidenceLines)) return false;
  return (
    record.outputTruncated === true ||
    /output truncated (?:for display|at capture)/.test(check.summary)
  );
}
