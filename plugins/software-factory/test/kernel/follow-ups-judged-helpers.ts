import { recordedConcernId } from "../../src/core/concerns.js";
import { task } from "./helpers.js";
import { type makeRuntime, writeTask } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

export const FOLLOW_UP_ALIASES = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  implementer: { harness: "fake", model: "fake-impl" },
  reviewer: { harness: "fake", model: "fake-review" },
  steward: { harness: "fake", model: "fake-steward" },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

export async function seedConcern(
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  slug: string,
  kind: "risk" | "upscope",
  text: string,
): Promise<string> {
  const id = recordedConcernId({ kind, text });
  await runtime.store.appendRecord(
    { iteration: 1, slug, step: "implement", round: 1, actor: "agent" },
    {
      ok: true,
      stop: { kind: "done" },
      outcome: outcome({
        ending: { ending: "integrate" },
        concerns: [{ kind, text, evidence: "src/index.ts:1" }],
      }),
    },
  );
  return id;
}

export function addFollowUp(
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  slug: string,
  concernId: string,
  extra: Partial<Parameters<typeof task>[1]> = {},
) {
  return writeTask(
    runtime,
    task(slug, {
      flow: "just-implement",
      source: "concern: 1",
      milestone: "m1",
      concerns: [concernId],
      ...extra,
    }),
  );
}
