import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import {
  formatBaseGates,
  recordedBaseGates,
} from "../../src/kernel/baseline.js";
import {
  beginPendingBaseCheck,
  hasInfraBaseline,
  maybeStartBaselineRecheck,
  waitForInFlightBaseChecks,
} from "../../src/kernel/baseline-recheck.js";
import { isInfraCheck } from "../../src/kernel/gate-predicates.js";
import { resolveBaseCommit } from "../../src/kernel/goal-base.js";
import { preflight } from "../../src/kernel/preflight.js";
import { task } from "./helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

describe("base gate status", () => {
  it("distinguishes no record from a green base", () => {
    expect(formatBaseGates(undefined)).toBe("not recorded");
    expect(
      formatBaseGates({ commit: "abcdef1234567890", ok: true, checks: [] }),
    ).toBe("base abcdef1234: green");
  });

  it("names a red base by commit and the failures that predate the task", () => {
    expect(
      formatBaseGates({
        commit: "abcdef1234567890",
        ok: false,
        checks: [
          {
            name: "package",
            ok: false,
            summary: "exit 1",
            output: "missing fixed.txt",
            fingerprint: "package:exit 1",
          },
        ],
      }),
    ).toBe(
      "base abcdef1234 was red before any task (pre-existing):\n### package: exit 1\nmissing fixed.txt",
    );
  });
});

describe("base gate walls", () => {
  it("records a timed-out base gate under its declared wall as infra", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "slow", command: "sleep 5", timeoutSec: 0.2 }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const pre = await preflight({
        configs: runtime.configs,
        paths: runtime.paths,
        store: runtime.store,
        harnesses: runtime.harnesses,
      });
      expect((await pre.base)?.infra).toBe(true);
      expect((await pre.base)?.ok).toBe(false);
      const [slow] = (await pre.base)!.checks;
      expect(slow?.summary).toBe("timed out after 0.2s");
      expect(isInfraCheck(slow!)).toBe(true);
      expect(slow?.details).toMatchObject({
        load: { start: expect.any(Number), end: expect.any(Number) },
        runningGates: { start: expect.any(Number), end: expect.any(Number) },
      });
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

function scriptImplementThenApprove(
  harness: FakeHarness,
  prompts: string[],
): void {
  // The gate stays red: the implementer adds work, not the fix.
  harness.script((req, ctx) => {
    prompts.push(promptWithFolder(req));
    fs.writeFileSync(path.join(req.cwd!, "feature.txt"), "feature\n", "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "added feature.txt",
        changeSummary: "add feature.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    prompts.push(promptWithFolder(req));
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "approved",
        verdict: "approve",
        changeSummary: "add feature.txt",
      }),
    );
    return fakeTurnResult(req);
  });
}

describe("base gate attribution", () => {
  it("hands the implementer and the reviewer the base tree's recorded red", async () => {
    const prompts: string[] = [];
    let pre: Awaited<ReturnType<typeof preflight>> | undefined;
    await runDispatchScenario({
      repo: { gates: [{ id: "package", command: "test -f fixed.txt" }] },
      tasks: [task("task", { scope: ["feature.txt"] })],
      script: (harness) => scriptImplementThenApprove(harness, prompts),
      // Pre-flight records the red base once; tasks start from this tree.
      prime: async (runtime) => {
        pre = await preflight({
          configs: runtime.configs,
          paths: runtime.paths,
          store: runtime.store,
          harnesses: runtime.harnesses,
        });
      },
      assert: async () => {
        const baseResult = await pre!.base;
        expect(baseResult?.ok).toBe(false);
        const baseCommit = baseResult!.commit;
        expect(prompts).toHaveLength(2);
        const recorded = `base ${baseCommit.slice(0, 10)} was red before any task (pre-existing):`;
        for (const prompt of prompts) {
          expect(prompt).toContain(recorded);
          expect(prompt).toContain("### package: exit 1");
        }
      },
    });
  });

  it("tells the implementer a red base that settles while its step opens", async () => {
    const prompts: string[] = [];
    await runDispatchScenario({
      tasks: [task("task", { scope: ["feature.txt"] })],
      script: (harness) => scriptImplementThenApprove(harness, prompts),
      // The base record is still open when the step first lists the records.
      prime: async (runtime) => {
        const settle = beginPendingBaseCheck(runtime.store.goalDir);
        const record = await runtime.store.startRecord({
          iteration: 0,
          step: "baseline",
          round: 1,
          actor: "script",
          base: "feedfacefeedfacefeedfacefeedfacefeedface",
        });
        setTimeout(() => {
          void record
            .finish({
              ok: false,
              wallMs: 0,
              checks: [
                {
                  name: "package",
                  ok: false,
                  summary: "exit 1",
                  output: "",
                  fingerprint: "package:exit 1",
                },
              ],
            })
            .finally(settle);
        }, 1000);
      },
      assert: () => {
        expect(prompts[0]).toContain(
          "base feedfacefe was red before any task (pre-existing):",
        );
      },
    });
  });
});

describe("background base check", () => {
  it("preflight returns before a slow base settles; attribution waits for it", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "package", command: "sleep 2; test -f fixed.txt" }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const pre = await preflight({
        configs: runtime.configs,
        paths: runtime.paths,
        store: runtime.store,
        harnesses: runtime.harnesses,
      });
      let settled = false;
      void pre.base?.then(() => {
        settled = true;
      });
      expect(settled).toBe(false);
      await waitForInFlightBaseChecks(runtime.store.goalDir);
      await pre.base;
      expect(settled).toBe(true);
      expect(recordedBaseGates(await runtime.store.listRecords())?.ok).toBe(
        false,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("names why a base gate could not run in the infra summary and log", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [
        {
          id: "package",
          command: "echo scratch-root-missing >&2; exit 126",
        },
      ],
    });
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const pre = await preflight({
        configs: runtime.configs,
        paths: runtime.paths,
        store: runtime.store,
        harnesses: runtime.harnesses,
      });
      const base = await pre.base;
      expect(base?.infra).toBe(true);
      expect(base?.checks[0]?.summary).toContain("scratch-root-missing");
    } finally {
      console.warn = origWarn;
      cleanupFlowRepo(repo);
    }
    const logged = warnings.join("\n");
    expect(logged).toContain("scratch-root-missing");
    expect(logged).toContain("re-checked in-run");
    expect(logged).not.toContain("retried next launch");
  });
});

describe("baseline recheck", () => {
  it("rechecks an infra baseline with 5-then-10-minute backoff until trusted", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "package", command: "test -f fixed.txt" }],
    });
    const commit = repo.git(["rev-parse", "HEAD"]).stdout.trim();
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      await runtime.store.appendRecord(
        {
          iteration: 0,
          step: "baseline-infra",
          round: 1,
          actor: "script",
          base: commit,
        },
        {
          ok: false,
          checks: [
            {
              name: "package",
              ok: false,
              summary: "could not run: exit 126",
              output: "",
              fingerprint: "seed",
            },
          ],
          wallMs: 0,
        },
      );
      expect(
        hasInfraBaseline(await runtime.store.listRecords(), runtime.repoPaths),
      ).toBe(true);
      let calls = 0;
      let current = 1_000_000;
      const runCheck = async () => {
        calls += 1;
        const cm = commit;
        if (calls <= 2) {
          return {
            commit: cm,
            ok: false,
            checks: [],
            fresh: true,
            infra: true,
          };
        }
        await runtime.store.appendRecord(
          {
            iteration: 0,
            step: "baseline",
            round: 1,
            actor: "script",
            base: cm,
          },
          { ok: true, checks: [], wallMs: 0 },
        );
        return {
          commit: cm,
          ok: true,
          checks: [],
          fresh: true,
          infra: false,
        };
      };
      const req = () => ({
        configs: runtime.configs,
        store: runtime.store,
        repoRoot: repo.dir,
        baseBranch: "main",
        commit,
        now: () => current,
        runCheck,
      });
      expect(await maybeStartBaselineRecheck(req())).toBeDefined();
      expect(calls).toBe(1);
      expect(await maybeStartBaselineRecheck(req())).toBeUndefined();
      expect(calls).toBe(1);
      current += 5 * 60_000;
      expect(await maybeStartBaselineRecheck(req())).toBeDefined();
      expect(calls).toBe(2);
      current += 5 * 60_000;
      expect(await maybeStartBaselineRecheck(req())).toBeUndefined();
      expect(calls).toBe(2);
      current += 5 * 60_000;
      expect(await maybeStartBaselineRecheck(req())).toBeDefined();
      expect(calls).toBe(3);
      current += 60 * 60_000;
      await maybeStartBaselineRecheck(req());
      expect(calls).toBe(3);
      expect(
        hasInfraBaseline(await runtime.store.listRecords(), runtime.repoPaths),
      ).toBe(false);
    } finally {
      console.log = origLog;
      cleanupFlowRepo(repo);
    }
    const logged = logs.join("\n");
    expect(logged).toContain(
      `base "main" at ${commit} re-checked: still could not run`,
    );
    expect(logged).toContain(`base "main" at ${commit} re-checked: green`);
  });

  it("dispatch starts an in-run recheck of a seeded infra baseline and lands a trusted record", async () => {
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      await runDispatchScenario({
        repo: { gates: [{ id: "package", command: "true" }] },
        tasks: [task("task", { scope: ["feature.txt"] })],
        script: (harness) => {
          harness.script((req, ctx) => {
            fs.writeFileSync(
              path.join(req.cwd!, "feature.txt"),
              "feature\n",
              "utf8",
            );
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "added feature.txt",
                changeSummary: "add feature.txt",
              }),
            );
            return fakeTurnResult(req);
          });
          harness.script((req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "approved",
                verdict: "approve",
                changeSummary: "add feature.txt",
              }),
            );
            return fakeTurnResult(req);
          });
        },
        prime: async (runtime) => {
          const commit = await resolveBaseCommit(
            runtime.paths.repoRoot,
            runtime.configs.repo.baseBranch,
          );
          if (!commit) {
            throw new Error("could not resolve base commit");
          }
          await runtime.store.appendRecord(
            {
              iteration: 0,
              step: "baseline-infra",
              round: 1,
              actor: "script",
              base: commit,
            },
            {
              ok: false,
              checks: [
                {
                  name: "package",
                  ok: false,
                  summary: "could not run: exit 126",
                  output: "",
                  fingerprint: "seed",
                },
              ],
              wallMs: 0,
            },
          );
        },
        assert: ({ records }) => {
          expect(recordedBaseGates(records)?.ok).toBe(true);
          expect(records.some((record) => record.step === "baseline")).toBe(
            true,
          );
        },
      });
    } finally {
      console.log = origLog;
    }
    expect(logs.join("\n")).toContain("re-checked: green");
  });
});
