import fs from "node:fs";
import path from "node:path";
import {
  type FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import {
  type Outcome,
  OUTCOME_CONTRACT_VERSION,
} from "../../src/kernel/types/outcome.js";

export function taskOutcome(
  ending: NonNullable<Outcome["ending"]>,
  extra: Partial<Outcome> = {},
): Outcome {
  return {
    version: OUTCOME_CONTRACT_VERSION,
    ending,
    summary: "task step summary",
    concerns: [],
    forward: [],
    ...extra,
  };
}

export const integrate = (
  changeSummary: string,
  extra: Partial<Outcome> = {},
) => taskOutcome({ ending: "integrate" }, { changeSummary, ...extra });

export function scriptStep(
  harness: FakeHarness,
  slug: string,
  step: string,
  outcome: Outcome,
  writeFile?: { name: string; content: string },
  round?: number,
): void {
  harness.script(
    (req, ctx) => {
      if (writeFile) {
        fs.writeFileSync(
          path.join(req.cwd!, writeFile.name),
          writeFile.content,
          "utf8",
        );
      }
      ctx.writeOutcome(outcome);
      return fakeTurnResult(req);
    },
    {
      when: (req) => {
        const id = fakeTurnIdentity(req);
        return (
          id.slug === slug &&
          id.step === step &&
          (round === undefined || id.record.endsWith(`-r${round}`))
        );
      },
    },
  );
}
