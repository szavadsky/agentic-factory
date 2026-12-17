import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { classifyOmpTurn } from "../../src/harness/omp/classify.js";
import { makeTmp } from "../helpers/tmp.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { installRunLogTee, openRunLog } from "../../src/kernel/run-log.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { BASE_ALIASES, implementerVars } from "./tier-fallback-helpers.js";
import { outcome } from "./test-env.js";

const AT = () => new Date("2026-01-02T03:04:05.000Z");
const STAMP = "2026-01-02T03:04:05.000Z";

function goalDir(): string {
  return makeTmp("factory-run-log-");
}

function content(file: string): string {
  return fs.readFileSync(file, "utf8");
}

describe("failed attempt boundaries", () => {
  it("logs each failed attempt before the true final stop without raw details", async () => {
    const { repo, goal } = setupFlowRepo({
      git: false,
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
      aliases: {
        ...BASE_ALIASES,
        implementer: {
          harness: "a",
          model: "ma",
          fallbacks: [
            { harness: "a", model: "ma2" },
            { harness: "b", model: "mb" },
          ],
        },
      },
    });
    const a = new FakeHarness({ id: "a" });
    const b = new FakeHarness({ id: "b" });
    const runtime = await makeRuntime(
      repo,
      goal,
      { a, b },
      { prepareIntegrationCheckout: false },
    );
    const root = goalDir();
    const log = openRunLog(root, "launch-attempts");
    const close = installRunLogTee(log, AT);
    const bind = whenTurn({ slug: "alpha", step: "implement" });
    const providerText = "provider-secret-message";
    const promptText = "PROMPT-SENTINEL-4321";
    try {
      const spoolStop = classifyOmpTurn({
        failure: {
          code: 1,
          signal: null,
          stderr: "",
          log: {
            path: "/logs/omp.2026-12-16.4242.log",
            errors: [
              'level=error message="RPC output delivery failed" error="Error: RPC output spool limit of 134217728 undelivered bytes exceeded"',
            ],
          },
        },
      });
      a.scriptResult({ stop: spoolStop }, { when: bind });
      a.scriptResult(
        {
          stop: { kind: "infra", cause: "quota", details: providerText },
          usage: { in: 40, out: 2 },
        },
        { when: bind },
      );
      b.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "recovered on b" }));
          return fakeTurnResult(req, { usage: { in: 1200, out: 34 } });
        },
        { when: bind },
      );
      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: repo.dir,
        meta: { iteration: 1, slug: "alpha", step: "implement", round: 1 },
        vars: { ...implementerVars, task_path: `/g/tasks/${promptText}.md` },
        expectation: "any",
      });

      const wholeLog = content(log.path);
      const lines = wholeLog
        .split("\n")
        .filter((line) => line.includes(" step=implement "));
      expect(lines).toEqual([
        `${STAMP} turn start iteration=1 slug=alpha step=implement round=1`,
        `${STAMP} turn attempt iteration=1 slug=alpha step=implement round=1 attempt=1 harness=a model=ma cause=infra:crash exit=1 signal=none usage=unreported`,
        `${STAMP} turn attempt iteration=1 slug=alpha step=implement round=1 attempt=2 harness=a model=ma2 cause=infra:quota exit=unknown usage=reported`,
        `${STAMP} turn end iteration=1 slug=alpha step=implement round=1 stop=done`,
      ]);
      expect(wholeLog).not.toContain(providerText);
      expect(wholeLog).not.toContain(promptText);
      expect(wholeLog).not.toContain("/logs/omp.2026-12-16.4242.log");

      expect(result.record.stop).toEqual({ kind: "done" });
      expect(result.record.model).toEqual({ id: "mb" });
      expect(
        result.record.attempts?.map((attempt) => [
          attempt.harness,
          attempt.model.id,
          attempt.stop.kind,
        ]),
      ).toEqual([
        ["a", "ma", "infra"],
        ["a", "ma2", "infra"],
        ["b", "mb", "done"],
      ]);
      expect(a.calls.map((call) => call.model.id)).toEqual(["ma", "ma2"]);
      expect(b.calls.map((call) => call.model.id)).toEqual(["mb"]);
      expect(result.record.usage?.in).toBe(1240);
      expect(result.record.usage?.out).toBe(36);
    } finally {
      close();
      cleanupFlowRepo(repo);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);
});
