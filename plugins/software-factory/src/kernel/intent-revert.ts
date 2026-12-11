import { makeCause } from "./cause.js";
import { intentRuleFinding } from "./pm/rules.js";
import { scriptMeta } from "./record.js";
import type { ArtifactStore } from "./types.js";

/**
 * Records an intent-turn revert: the rule it broke and every file the
 * revert restored, so no revert on this path is silent.
 */
export async function recordIntentRevert(
  store: ArtifactStore,
  opts: {
    iteration: number;
    slug?: string;
    restored: readonly string[];
    reason: string;
  },
): Promise<void> {
  await store.appendRecord(
    scriptMeta(opts.iteration, "intent-reconcile", {
      round: 1,
      ...(opts.slug ? { slug: opts.slug } : {}),
    }),
    {
      ok: false,
      cause: makeCause(
        "invalid-outcome",
        intentRuleFinding(
          `intent turn reverted; restored: ${opts.restored.join(", ")}; ${opts.reason}`,
        ),
      ),
    },
  );
}
