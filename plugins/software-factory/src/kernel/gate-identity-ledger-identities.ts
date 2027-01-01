import { findingFingerprint, type Finding } from "../core/checks/findings.js";
import type { CheckResult } from "../core/checks/types.js";
import { fingerprintText } from "../core/fingerprint.js";
import type {
  GateFailureIdentity,
  GateLedgerEntry,
} from "./gate-identity-ledger-types.js";
import {
  findingDetails,
  gateDiagnosticLines,
  junitDetails,
  UNIDENTIFIED_GATE_FAILURE,
} from "./gate-predicates.js";
import { gateSignatureKey, gateSignatures } from "./gates-signatures.js";
import type { GateConfig, OpenDevCicdConcern } from "./types.js";
import type { CicdConcernKind } from "./types/outcome.js";

/**
 * Distinct unstructured failure fingerprints observed on one gate before a
 * changing output is treated as per-run noise and collapsed to the gate name.
 */
const VOLATILE_UNSTRUCTURED_THRESHOLD = 2;

const LEDGER_PREEXISTING_PREFIX = "ledger\u0000";

/** Signature prefix of one console line of a red that named no failure. */
const LINE_SIGNATURE = "line: ";
/** Signature prefix of a whole multi-line console red, see `consoleOutputIdentity`. */
const OUTPUT_SIGNATURE = "output: ";

const ISO_TIMESTAMP =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const RFC_DATE =
  /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+(?:\d{1,2}\s+[A-Z][a-z]{2}|[A-Z][a-z]{2}\s+\d{1,2})(?:\s+\d{4})?(?:\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:\s+(?:GMT|UTC|[+-]\d{4}))?)?/g;
const DATE_ONLY = /\b\d{4}[-/]\d{2}[-/]\d{2}\b/g;
const TIME_ONLY = /\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g;
const EPOCH_NUM = /\b\d{10,13}\b/g;
const DURATION_NUM =
  /\b\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds|m|min|mins)\b/gi;
const EMPTY_BRACKETS = /\[\s*\]|\(\s*\)|<\s*>/g;

/** Strips timestamps and volatile timing tokens from gate failure text. */
export function stripTimestamps(text: string): string {
  return text
    .replace(ISO_TIMESTAMP, "")
    .replace(RFC_DATE, "")
    .replace(DATE_ONLY, "")
    .replace(TIME_ONLY, "")
    .replace(EPOCH_NUM, "")
    .replace(DURATION_NUM, "")
    .replace(EMPTY_BRACKETS, "")
    .replace(/\s+/g, " ")
    .trim();
}

function hasMeaningfulText(text: string): boolean {
  return /[a-z0-9]/i.test(text);
}

/** Pre-existing set key for a ledger entry `(gate, fingerprint)`, scoped to `repo`. */
export function ledgerPreexistingKey(
  gate: string,
  fingerprint: string,
  repo = "",
): string {
  const scope = repo ? `${repo}\u0000` : "";
  return `${LEDGER_PREEXISTING_PREFIX}${scope}${gate}\u0000${fingerprint}`;
}

/**
 * Composite map key for `(gate, fingerprint)` within the ledger, scoped to `repo`.
 */
export function ledgerEntryKey(
  gate: string,
  fingerprint: string,
  repo = "",
): string {
  return repo
    ? `${repo}\u0000${gate}\u0000${fingerprint}`
    : `${gate}\u0000${fingerprint}`;
}

export function repoScopedKey(key: string, repo?: string): string {
  return repo ? `${repo}\u0000${key}` : key;
}

export function hasPreexistingKey(
  preexisting: ReadonlySet<string>,
  key: string,
  repo?: string,
): boolean {
  const exact = repoScopedKey(key, repo);
  if (preexisting.has(exact)) return true;
  for (const candidate of preexisting) {
    if (
      repo === undefined &&
      !candidate.startsWith(LEDGER_PREEXISTING_PREFIX) &&
      candidate.endsWith(`\u0000${key}`)
    ) {
      return true;
    }
  }
  return false;
}

export function hasLedgerPreexistingKey(
  preexisting: ReadonlySet<string>,
  gate: string,
  fingerprint: string,
  repo?: string,
): boolean {
  const exact = ledgerPreexistingKey(gate, fingerprint, repo ?? "");
  if (preexisting.has(exact)) return true;
  for (const candidate of preexisting) {
    if (
      repo === undefined &&
      candidate.startsWith(LEDGER_PREEXISTING_PREFIX) &&
      candidate.endsWith(`\u0000${gate}\u0000${fingerprint}`)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Fingerprints of unstructured ledger entries for `gate` not resolved by a
 * pass. Whole-output entries are counted apart from line entries, so neither
 * kind makes the other look volatile.
 */
export function openUnstructuredForGate(
  entries: Iterable<GateLedgerEntry>,
  gate: string,
  opts: { outputs?: boolean; repo?: string } = {},
): Set<string> {
  const out = new Set<string>();
  for (const entry of entries) {
    if (entry.gate !== gate || !entry.unstructured) continue;
    if (opts.repo !== undefined && (entry.repo ?? "") !== opts.repo) continue;
    if (isOutputIdentity(entry) !== (opts.outputs ?? false)) continue;
    if (entry.state === "open" || !entry.resolvedByPass) {
      out.add(entry.fingerprint);
    }
  }
  return out;
}

/** Whether a ledger entry is a flaky failure quarantined from re-opening. */
export function isFlakyQuarantineEntry(entry: GateLedgerEntry): boolean {
  if (entry.flaky === true) return true;
  if (entry.state !== "open") return false;
  if (entry.owner?.kind === "debt") return true;
  return (
    entry.owner?.kind === "task" && entry.lastRoutedIteration === undefined
  );
}

function reportErrors(findings: readonly Finding[]): Finding[] {
  return findings.filter(
    (finding) => finding.tool !== "log" && finding.severity === "error",
  );
}

function findingLedgerIdentity(
  gate: string,
  finding: Finding,
): GateFailureIdentity {
  if (finding.rule !== undefined) {
    const stripped = stripTimestamps(finding.rule);
    if (stripped === finding.rule) {
      return {
        gate,
        fingerprint: finding.fingerprint,
        unstructured: false,
        label: finding.file
          ? `${finding.file} > ${finding.rule}`
          : finding.rule,
      };
    }
    if (!hasMeaningfulText(stripped)) {
      return {
        gate,
        fingerprint: UNIDENTIFIED_GATE_FAILURE,
        unstructured: true,
        label: UNIDENTIFIED_GATE_FAILURE,
      };
    }
    return {
      gate,
      fingerprint: findingFingerprint({ ...finding, rule: stripped }),
      unstructured: true,
      label: finding.file ? `${finding.file} > ${stripped}` : stripped,
    };
  }
  const stripped = stripTimestamps(finding.message);
  if (!hasMeaningfulText(stripped)) {
    return {
      gate,
      fingerprint: UNIDENTIFIED_GATE_FAILURE,
      unstructured: true,
      label: UNIDENTIFIED_GATE_FAILURE,
    };
  }
  const fingerprint =
    stripped === finding.message
      ? finding.fingerprint
      : findingFingerprint({ ...finding, message: stripped });
  return {
    gate,
    fingerprint,
    unstructured: true,
    label: finding.file ? `${finding.file} > ${stripped}` : stripped,
  };
}

function deduplicateIdentities(
  items: readonly GateFailureIdentity[],
): GateFailureIdentity[] {
  const seen = new Set<string>();
  const out: GateFailureIdentity[] = [];
  for (const item of items) {
    const key = ledgerEntryKey(item.gate, item.fingerprint, item.repo);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function stampRepo(
  identities: readonly GateFailureIdentity[],
  repo: string | undefined,
): GateFailureIdentity[] {
  return repo ? identities.map((item) => ({ ...item, repo })) : [...identities];
}

export function ledgerCheckIdentities(
  check: CheckResult,
  opts: {
    openUnstructuredFingerprints?: ReadonlySet<string>;
    repo?: string;
  } = {},
): GateFailureIdentity[] {
  const repo = opts.repo ?? check.repo;
  return stampRepo(rawLedgerCheckIdentities(check, opts), repo);
}

/**
 * Extracts stable `(gate, fingerprint)` failure identities from a failing
 * `CheckResult`. Timestamp-only or per-run-volatile unstructured outputs fall
 * back to `UNIDENTIFIED_GATE_FAILURE`.
 */
function rawLedgerCheckIdentities(
  check: CheckResult,
  opts: {
    openUnstructuredFingerprints?: ReadonlySet<string>;
    repo?: string;
  } = {},
): GateFailureIdentity[] {
  const gate = check.name;
  const findings = findingDetails(check);
  if (findings) {
    const errors = reportErrors(findings);
    if (errors.length > 0) {
      return applyVolatileFallback(
        gate,
        deduplicateIdentities(
          errors.map((finding) => findingLedgerIdentity(gate, finding)),
        ),
        opts.openUnstructuredFingerprints,
      );
    }
  }
  const junit = junitDetails(check);
  if (junit) {
    const sigs = [...gateSignatures(check)];
    if (sigs.length > 0) {
      return sigs.map((sig) => ({
        gate,
        fingerprint: gateSignatureKey(gate, sig),
        unstructured: false,
        label: sig,
      }));
    }
  }
  const items: GateFailureIdentity[] = [];
  for (const cleaned of gateDiagnosticLines(check)) {
    const stripped = stripTimestamps(cleaned);
    if (!hasMeaningfulText(stripped)) continue;
    const sig = `${LINE_SIGNATURE}${stripped}`;
    items.push({
      gate,
      fingerprint: gateSignatureKey(gate, sig),
      unstructured: true,
      label: sig,
    });
  }
  if (items.length === 0) {
    return [
      {
        gate,
        fingerprint: UNIDENTIFIED_GATE_FAILURE,
        unstructured: true,
        label: UNIDENTIFIED_GATE_FAILURE,
      },
    ];
  }
  return applyVolatileFallback(
    gate,
    deduplicateIdentities(items),
    opts.openUnstructuredFingerprints,
  );
}

export function applyVolatileFallback(
  gate: string,
  items: readonly GateFailureIdentity[],
  openUnstructuredFingerprints?: ReadonlySet<string>,
): GateFailureIdentity[] {
  if (
    !openUnstructuredFingerprints ||
    openUnstructuredFingerprints.size < VOLATILE_UNSTRUCTURED_THRESHOLD
  ) {
    return [...items];
  }
  const mapped = items.map((item) => {
    if (
      !item.unstructured ||
      openUnstructuredFingerprints.has(item.fingerprint)
    ) {
      return item;
    }
    return {
      gate,
      fingerprint: UNIDENTIFIED_GATE_FAILURE,
      ...(item.repo ? { repo: item.repo } : {}),
      unstructured: true,
      label: UNIDENTIFIED_GATE_FAILURE,
    };
  });
  return deduplicateIdentities(mapped);
}

function hasSignaturePrefix(
  item: Pick<GateFailureIdentity, "gate" | "fingerprint">,
  prefix: string,
): boolean {
  return item.fingerprint.startsWith(gateSignatureKey(item.gate, prefix));
}

/** Whether an identity names a whole console output rather than one line. */
export function isOutputIdentity(
  item: Pick<GateFailureIdentity, "gate" | "fingerprint">,
): boolean {
  return hasSignaturePrefix(item, OUTPUT_SIGNATURE);
}

/**
 * The one identity of a multi-line console red, from its line identities. An
 * exit code does not say which line is the failure, so a flip belongs to the
 * output as a whole; line order is ignored because parallel steps interleave.
 * Undefined when a report named the failures or one line already names the red.
 */
export function consoleOutputIdentity(
  items: readonly GateFailureIdentity[],
): GateFailureIdentity | undefined {
  const last = items.at(-1);
  if (
    !last ||
    items.length < 2 ||
    !items.every((item) => hasSignaturePrefix(item, LINE_SIGNATURE))
  ) {
    return undefined;
  }
  const lines = items.map((item) => item.fingerprint).sort();
  const hash = fingerprintText(lines.join("\n"), { lowercase: false });
  return {
    gate: last.gate,
    fingerprint: gateSignatureKey(last.gate, `${OUTPUT_SIGNATURE}${hash}`),
    ...(last.repo ? { repo: last.repo } : {}),
    unstructured: true,
    label: `${items.length} output lines, last ${last.label}`,
  };
}

export function ledgerEntriesFor(
  map: ReadonlyMap<string, GateLedgerEntry>,
  gate: string,
  fingerprint: string,
  repo?: string,
): GateLedgerEntry[] {
  if (repo !== undefined) {
    const entry = map.get(ledgerEntryKey(gate, fingerprint, repo));
    return entry ? [entry] : [];
  }
  return [...map.values()].filter(
    (entry) => entry.gate === gate && entry.fingerprint === fingerprint,
  );
}

export function openConsoleOutput(
  map: ReadonlyMap<string, GateLedgerEntry>,
  check: CheckResult,
  repo?: string,
): GateFailureIdentity | undefined {
  const output = consoleOutputIdentity(ledgerCheckIdentities(check, { repo }));
  if (!output) return undefined;
  const entry = ledgerEntriesFor(
    map,
    output.gate,
    output.fingerprint,
    output.repo,
  ).find((candidate) => candidate.state === "open");
  if (!entry) return undefined;
  return entry.repo ? { ...output, repo: entry.repo } : output;
}

/**
 * Flip identities with each gate's console lines collapsed to its whole
 * output. Lines that all have an open owner stay separate: that failure is
 * already routed, and a new identity would route it a second time.
 */
export function collapseConsoleLines(
  identities: readonly GateFailureIdentity[],
  ledger: ReadonlyMap<string, GateLedgerEntry>,
): GateFailureIdentity[] {
  const byGate = Map.groupBy(identities, (identity) => identity.gate);
  return [...byGate.values()].flatMap((items) => {
    const output = consoleOutputIdentity(items);
    const routed = items.every(
      (item) =>
        ledger.get(ledgerEntryKey(item.gate, item.fingerprint, item.repo))
          ?.state === "open",
    );
    return output && !routed ? [output] : items;
  });
}

/**
 * Whether `known` holds every failure identity of a red check, or the whole
 * console output it repeats.
 */
export function isKnownRed(
  check: CheckResult,
  known: (identity: GateFailureIdentity) => boolean,
): boolean {
  const identities = ledgerCheckIdentities(check);
  if (identities.every(known)) return true;
  const output = consoleOutputIdentity(identities);
  return output !== undefined && known(output);
}

/** Stable fingerprint for a dev-raised CI/CD concern targeting a specific test file. */
export function devCicdFileFingerprint(
  gate: string,
  kind: CicdConcernKind,
  file: string,
): string {
  return fingerprintText(`${gate}\u0000${kind}\u0000${file}`, {
    lowercase: false,
  });
}

/** Stable fingerprint for a dev-raised CI/CD concern without file granularity. */
export function devCicdConcernFingerprint(
  gate: string,
  concern: Pick<OpenDevCicdConcern, "kind" | "summary" | "evidence">,
): string {
  const summary = stripTimestamps(concern.summary);
  const evidence = concern.evidence ? stripTimestamps(concern.evidence) : "";
  if (!hasMeaningfulText(summary) && !hasMeaningfulText(evidence)) {
    return UNIDENTIFIED_GATE_FAILURE;
  }
  return fingerprintText(
    `${gate}\u0000${concern.kind}\u0000${summary}\u0000${evidence}`,
    { lowercase: false },
  );
}

/** Whether `gate` appears as a whole identifier token in `text`. */
export function gateNamedInText(gate: string, text: string): boolean {
  const escaped = gate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^a-zA-Z0-9_-])${escaped}(?:$|[^a-zA-Z0-9_-])`).test(
    text,
  );
}

/** Resolves the gate id a dev CI/CD concern belongs to. */
export function resolveDevCicdGateName(
  gates: readonly GateConfig[],
  concern: Pick<OpenDevCicdConcern, "summary" | "evidence">,
  fallbackGate?: GateConfig,
): string {
  const text = `${concern.evidence ?? ""}\n${concern.summary}`;
  for (const gate of gates) {
    if (gateNamedInText(gate.id, text)) return gate.id;
  }
  return fallbackGate?.id ?? "tests";
}
