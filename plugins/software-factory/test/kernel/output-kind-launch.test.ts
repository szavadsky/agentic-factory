import { describe, expect, it } from "bun:test";
import { launchKindOf } from "../../src/kernel/launch-kind.js";
import { outcomeLaunchKind } from "../../src/kernel/output-kind.js";
import type { Outcome } from "../../src/kernel/types.js";
import { taskOutcome } from "./task-endings-helpers.js";
import { outcome } from "./test-env.js";

const integrated = (extra: Record<string, unknown> = {}): Outcome =>
  ({ ...taskOutcome({ ending: "integrate" }), ...extra }) as Outcome;

describe("outcome launch kind", () => {
  it("keeps QA changes ahead of a stopping ending's failure", () => {
    const qaChanges = { verdict: "changes", findings: ["task.txt:1 needs v2"] };
    const blocked = integrated({
      ending: { ending: "no-commit", why: "blocked", note: "waiting" },
      qa: qaChanges,
    });
    expect(outcomeLaunchKind(blocked)).toBe("qa-finding");
    expect(launchKindOf({ outcome: blocked })).toBe("qa-finding");
    expect(
      outcomeLaunchKind(
        integrated({
          ending: { ending: "no-commit", why: "moot", note: "already fixed" },
          qa: qaChanges,
        }),
      ),
    ).toBe("qa-finding");
    expect(
      outcomeLaunchKind(
        integrated({
          ending: {
            ending: "do-not-integrate",
            wrong: "wrong",
            wouldHelp: "better",
          },
          qa: qaChanges,
        }),
      ),
    ).toBe("qa-finding");
    expect(
      outcomeLaunchKind(
        outcome({ status: "failed", version: 2, qa: qaChanges }),
      ),
    ).toBe("qa-finding");
    expect(
      outcomeLaunchKind(
        outcome({ status: "blocked", version: 2, qa: qaChanges }),
      ),
    ).toBe("qa-finding");
    expect(
      outcomeLaunchKind(
        integrated({
          ending: { ending: "no-commit", why: "blocked", note: "waiting" },
          qa: { verdict: "accept", findings: [] },
        }),
      ),
    ).toBe("failure");
    expect(
      outcomeLaunchKind(
        integrated({
          ending: { ending: "no-commit", why: "blocked", note: "waiting" },
          verdict: "changes",
          qa: qaChanges,
        }),
      ),
    ).toBe("change-request");
  });
});
