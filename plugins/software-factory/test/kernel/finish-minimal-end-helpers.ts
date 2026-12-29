import type { RecordEnd, RecordStart } from "../../src/kernel/types.js";

export function startMeta(slug: string, step = "implement"): RecordStart {
  return {
    iteration: 1,
    slug,
    step,
    round: 1,
    actor: "agent",
    alias: "implementer",
    model: { id: "fake" },
  };
}

export function implAliases() {
  return {
    implementer: {
      harness: "fake",
      model: "fake-model",
      prompt: "implementer",
    },
  };
}

export function unserializableEnd(withOutcome = false): RecordEnd {
  const exploding = {
    toJSON() {
      throw new Error("forced serialization failure");
    },
  };
  return {
    stop: { kind: "done" },
    ...(withOutcome
      ? {
          outcome: {
            ending: { ending: "integrate" },
            summary: "delivered",
            concerns: [],
            forward: [],
            bad: exploding,
          } as unknown as RecordEnd["outcome"],
        }
      : {
          checks: [
            {
              name: "gate",
              ok: true,
              summary: "ok",
              output: "",
              fingerprint: "fp",
              details: exploding,
            },
          ],
        }),
  };
}
