import { describe, expect, it } from "bun:test";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runPm } from "../../src/kernel/pm.js";
import { cleanup } from "./launch-folder-helpers.js";
import { pmRecords, setup, stateWith } from "./pm-delta-helpers.js";
import { outcome } from "./test-env.js";

describe("PM derive turn after a fallback leg delivered", () => {
  it("resumes that leg's session on the next iteration", async () => {
    const { root, runtime, fake } = await setup();
    try {
      const fallback = new FakeHarness({ id: "fb" });
      runtime.harnesses = new Map(runtime.harnesses).set("fb", fallback);
      runtime.configs.run.aliases.pm = {
        harness: "fake",
        model: "fake-pm",
        fallbacks: [{ harness: "fb", model: "fb-pm" }],
      };
      fake.script((req) =>
        fakeTurnResult(req, {
          stop: { kind: "infra", cause: "unavailable" },
        }),
      );
      fallback.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "first derive" }));
        return fakeTurnResult(req);
      });
      const state = stateWith({ alpha: "pending" });
      await runPm(runtime, { iteration: 1, state, cwd: root });
      const first = (await pmRecords(runtime)).at(-1)!;
      expect(first.session?.harness).toBe("fb");

      fallback.script((req, ctx) => {
        expect(req.session?.id).toBe(first.session!.id);
        ctx.writeOutcome(outcome({ summary: "second derive" }));
        return fakeTurnResult(req);
      });
      const second = await runPm(runtime, { iteration: 2, state, cwd: root });

      expect(second.status).toBe("done");
      expect(fake.calls).toHaveLength(1);
      expect(fallback.calls).toHaveLength(2);
    } finally {
      await cleanup(root);
    }
  });
});
