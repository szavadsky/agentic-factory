import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { runFront } from "../../src/kernel/front.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("ingestion stop cause", () => {
  it("carries a failing step's bare infra stop cause for wait-and-retry", async () => {
    const { repo, goalDir, goal } = setupFlowRepo({
      process: {
        ingestion: [
          { id: "branch" },
          { id: "front" },
          { id: "requirements", prompt: "front", alias: "pm" },
        ],
      },
      classYaml: null,
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      // An annotated intent keeps this turn on ingestion, not slug triage.
      fs.appendFileSync(path.join(goalDir, "intent.md"), "[[Demo]]\n");
      harness.script(
        (req, ctx) => {
          const pack = path.join(goalDir, contextPackRelPath(1));
          fs.mkdirSync(path.dirname(pack), { recursive: true });
          fs.writeFileSync(pack, "# Pack\n", "utf8");
          fs.writeFileSync(
            path.join(goalDir, "class.yaml"),
            "class: bigger\n",
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: "classified bigger" }));
          return Promise.resolve(fakeTurnResult(req));
        },
        { when: whenTurn({ step: "front" }) },
      );
      harness.script(
        (req) =>
          fakeTurnResult(req, {
            stop: { kind: "infra", cause: "auth", details: "token outage" },
          }),
        { when: whenTurn({ step: "requirements" }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const result = await runFront(runtime, {
        iteration: 1,
        state: derive([], [], runtime.configs.process.flows),
      });
      expect(result.action).toBe("infra");
      expect(result.step).toBe("requirements");
      expect(result.cause).toContain("produced no outcome");
      expect(result.stopCause).toBe("auth");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
