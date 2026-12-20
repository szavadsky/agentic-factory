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
} from "./gates-normalise.js";
import {
  gateSignatureKey,
  gateSignatures,
  UNIDENTIFIED_GATE_FAILURE,
} from "./gates-signatures.js";
import type { GateConfig, OpenDevCicdConcern } from "./types.js";
import type { CicdConcernKind } from "./types/outcome.js";

/**
 * Distinct unstructured failure fingerprints observed on one gate before a
 * changing output is treated as per-run noise and collapsed to the gate name.
 */
const VOLATILE_UNSTRUCTURED_THRESHOLD = 2;

const LEDGER_PREEXISTING_PREFIX = "ledger\u0000";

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

/** Pre-existing set key for a ledger entry `(gate, fingerprint)`. */
export function ledgerPreexistingKey(
  gate: string,
  fingerprint: string,
): string {
  return `${LEDGER_PREEXISTING_PREFIX}${gate}\u0000${fingerprint}`;
}

/** Composite map key for `(gate, fingerprint)` within the ledger. */
export function ledgerEntryKey(gate: string, fingerprint: string): string {
  return `${gate}\u0000${fingerprint}`;
}

/** Fingerprints of unstructured ledger entries for `gate` not resolved by a pass. */
export function openUnstructuredForGate(
  entries: Iterable<GateLedgerEntry>,
  gate: string,
): Set<string> {
  const out = new Set<string>();
  for (const entry of entries) {
    if (entry.gate !== gate || !entry.unstructured) continue;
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
    const key = ledgerEntryKey(item.gate, item.fingerprint);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * Extracts stable `(gate, fingerprint)` failure identities from a failing
 * `CheckResult`. Timestamp-only or per-run-volatile unstructured outputs fall
 * back to `UNIDENTIFIED_GATE_FAILURE`.
 */
export function ledgerCheckIdentities(
  check: CheckResult,
  opts: {
    openUnstructuredFingerprints?: ReadonlySet<string>;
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
    const sig = `line: ${stripped}`;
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
      unstructured: true,
      label: UNIDENTIFIED_GATE_FAILURE,
    };
  });
  return deduplicateIdentities(mapped);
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
