/** Failure units and matching text for gate adjudications. */
import type { CheckResult, Finding } from "../core/checks/types.js";
import { isForbiddenFailureUnit } from "./gate-adjudication-forbidden.js";
import type { AdjudicationFailureUnit } from "./gate-adjudication-types.js";
import { ledgerCheckIdentities } from "./gate-identity-ledger-identities.js";
import type { GateAdjudication } from "./types.js";

function errorFindings(check: CheckResult): Finding[] {
  const details = check.details;
  if (!details || typeof details !== "object") return [];
  const findings = (details as { findings?: unknown }).findings;
  if (!Array.isArray(findings)) return [];
  const errors: Finding[] = [];
  for (const finding of findings) {
    if (typeof finding !== "object" || finding === null) continue;
    if ((finding as Partial<Finding>).severity === "error")
      errors.push(finding as Finding);
  }
  return errors;
}

/** One matchable unit per error finding: `file > rule`, or the rule alone. */
function findingUnits(check: CheckResult): AdjudicationFailureUnit[] {
  return errorFindings(check).map((finding) => {
    const name = finding.rule ?? finding.message;
    return {
      label: finding.file ? `${finding.file} > ${name}` : name,
      texts: [
        finding.file,
        finding.rule,
        finding.message,
        finding.fingerprint,
      ].filter((text): text is string => Boolean(text)),
    };
  });
}

export function failureUnits(check: CheckResult): AdjudicationFailureUnit[] {
  const units = findingUnits(check);
  if (units.length > 0) return units;
  const labels = [
    ...new Set(
      ledgerCheckIdentities(check).map(
        (identity) => identity.label ?? identity.fingerprint,
      ),
    ),
  ];
  return labels.map((label) => ({ label, texts: [label] }));
}

/**
 * Every text a failing check names its failures with: the findings' file,
 * rule and fingerprint, the summary, any recorded flakes, and the output
 * lines. A `test` judgement matches when one of these texts contains it.
 */
export function checkTexts(check: CheckResult): string[] {
  const texts: string[] = [];
  for (const finding of errorFindings(check)) {
    if (finding.file) texts.push(finding.file);
    if (finding.rule) texts.push(finding.rule);
    if (finding.fingerprint) texts.push(finding.fingerprint);
  }
  texts.push(check.summary, ...(check.flaky ?? []));
  texts.push(...check.output.split("\n"));
  return texts;
}

/** Whether a wrong-rule judgement matches a forbidden failure unit. */
export function isForbiddenAdjudication(
  check: CheckResult,
  adjudication: GateAdjudication,
): boolean {
  const units = failureUnits(check);
  const test = adjudication.test;
  const picked =
    test === undefined
      ? units
      : units.filter((unit) => unit.label.includes(test));
  return (picked.length > 0 ? picked : units).some(isForbiddenFailureUnit);
}
