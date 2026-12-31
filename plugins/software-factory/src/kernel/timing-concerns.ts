/** Turn stored end-to-end flow slowdowns on gate checks into concerns once. */

import type { CheckResult } from "../core/checks/types.js";
import {
  flowSlowdownConcernOf,
  formatFlowSlowdownConcern,
} from "../core/test-durations.js";
import type { FlowSlowdownConcern } from "../core/test-durations-types.js";
import type { Concern, Outcome } from "./types/outcome.js";

/** Details key marking a gate check whose timing concerns were already raised. */
const TIMING_CONCERNS_RAISED_DETAIL = "timingConcernsRaised";

/** Reads valid timing concerns stored on one gate check; malformed entries are ignored. */
function checkTimingConcerns(check: CheckResult): FlowSlowdownConcern[] {
  const details = check.details;
  if (typeof details !== "object" || details === null) return [];
  const raw = (details as Record<string, unknown>).timingConcerns;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const concern = flowSlowdownConcernOf(entry);
    return concern === undefined ? [] : [concern];
  });
}

/** Stable concern text for one gate's flow slowdown, so reuse and repeats stay one concern. */
function timingConcernText(gate: string, flow: string): string {
  return `end-to-end flow ${flow} slowed beyond its usual spread on gate ${gate}`;
}

function timingConcern(gate: string, slowdown: FlowSlowdownConcern): Concern {
  return {
    kind: "debt",
    text: timingConcernText(gate, slowdown.flow),
    evidence: `${gate}: ${formatFlowSlowdownConcern(slowdown)}`,
  };
}

/**
 * Takes the timing concerns stored on checks, one per gate and flow, and marks
 * those checks so reusing the same gate result does not raise them again.
 */
export function extractTimingConcerns(checks: readonly CheckResult[]): {
  markedChecks: CheckResult[];
  concerns: Concern[];
} {
  const concerns: Concern[] = [];
  const seen = new Set<string>();
  const markedChecks = checks.map((check) => {
    const details =
      typeof check.details === "object" && check.details !== null
        ? (check.details as Record<string, unknown>)
        : undefined;
    if (details?.[TIMING_CONCERNS_RAISED_DETAIL] === true) return check;
    const slowdowns = checkTimingConcerns(check);
    if (slowdowns.length === 0) return check;
    for (const slowdown of slowdowns) {
      const text = timingConcernText(check.name, slowdown.flow);
      if (seen.has(text)) continue;
      seen.add(text);
      concerns.push(timingConcern(check.name, slowdown));
    }
    return {
      ...check,
      details: { ...(details ?? {}), [TIMING_CONCERNS_RAISED_DETAIL]: true },
    };
  });
  return {
    markedChecks: markedChecks.some((check, index) => check !== checks[index])
      ? markedChecks
      : [...checks],
    concerns,
  };
}

/** The record outcome raising the extracted timing concerns, absent when none. */
export function timingConcernOutcome(concerns: readonly Concern[]): {
  outcome?: Outcome;
} {
  if (concerns.length === 0) return {};
  return {
    outcome: {
      status: "done",
      summary:
        concerns.length === 1
          ? "raised 1 end-to-end timing concern"
          : `raised ${concerns.length} end-to-end timing concerns`,
      concerns: [...concerns],
      forward: [],
    },
  };
}
