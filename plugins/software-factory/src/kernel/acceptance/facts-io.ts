/** Reading and writing a launch folder's acceptance facts file. */

import { gunzipSync, gzipSync } from "node:zlib";
import type { AcceptanceFacts, StoredPlanSnapshot } from "./types.js";
import type { PlanSnapshot } from "../pm/types.js";
import { taskDigests } from "./task-originals.js";

/** Step-relative name of the facts file beside `validate.ts`. */
export const ACCEPTANCE_FILE = "acceptance.json";

export function unpackPlanText(packed: string | undefined): string {
  return packed === undefined
    ? ""
    : gunzipSync(Buffer.from(packed, "base64")).toString("utf8");
}

/** Plan snapshots as the folder keeps them; already stored entries pass through. */
function storedPlans(
  plans: readonly (PlanSnapshot | StoredPlanSnapshot)[],
): StoredPlanSnapshot[] {
  return plans.map((entry) =>
    "plan" in entry
      ? {
          scope: entry.plan.scope,
          exists: entry.exists,
          ...(entry.exists
            ? { packedText: gzipSync(entry.text).toString("base64") }
            : {}),
        }
      : entry,
  );
}

/**
 * The facts file's JSON, keeping the Maps and Sets the checks read. The
 * unnarrowed outcome schema is not stored: it lists fields the turn was not
 * offered, and `factory validate` regenerates it from the outcome schema. PM
 * plan snapshots carry a scope and packed text, so no sibling plan's path or
 * readable text enters the folder. `redact` rewrites
 * every string value, so a folder that must not name the records root can
 * redact before JSON escaping hides the root. A task text that redaction changes gets digests of its exact text beside it, so the self-check can still compare.
 */
export function encodeFacts(
  facts: AcceptanceFacts,
  redact?: (text: string) => string,
): string {
  const withPlans = facts.pm
    ? {
        ...facts,
        pm: {
          ...facts.pm,
          ...(redact
            ? {
                taskDigests: taskDigests(
                  facts.pm.check.taskSnapshot,
                  redact,
                  facts.process.taskTypes,
                ),
              }
            : {}),
          check: {
            ...facts.pm.check,
            plansBefore: storedPlans(facts.pm.check.plansBefore),
          },
        },
      }
    : facts;
  const stored = withPlans.narrowing
    ? {
        ...withPlans,
        narrowing: { narrowed: withPlans.narrowing.narrowed },
      }
    : withPlans;
  return `${JSON.stringify(stored, (_key, value: unknown) =>
    value instanceof Map
      ? { $map: [...value] }
      : value instanceof Set
        ? { $set: [...value] }
        : typeof value === "string" && redact !== undefined
          ? redact(value)
          : value,
  )}\n`;
}

export function decodeFacts(text: string): AcceptanceFacts {
  return JSON.parse(text, (_key, value) => {
    if (Array.isArray(value?.$map)) return new Map(value.$map);
    if (Array.isArray(value?.$set)) return new Set(value.$set);
    return value;
  }) as AcceptanceFacts;
}
