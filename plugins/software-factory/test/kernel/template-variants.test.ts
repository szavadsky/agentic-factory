import { afterEach, describe, expect, it } from "bun:test";
import path from "node:path";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { runTurn, trackedTarget } from "../../src/kernel/flow-turn.js";
import { firstAskFragment } from "../../src/kernel/prompts.js";
import {
  resumableRef,
  resolveResumableRef,
} from "../../src/kernel/sessions.js";
import { createAcpxStub } from "../harness/acpx-stub.js";
import { flag, silent } from "../harness/omp-resume-helpers.js";
import { task } from "./helpers.js";
import { lastRender } from "./prompt-render-recorder.js";
import { cleanupFlowRepo } from "./s2-helpers.js";
import {
  basePromptFiles,
  cleanupFixtureRoots,
  expectedFolder,
  fixtureLibrary,
  IMPLEMENT_META,
  makeHarnessRuntime,
  makeSession,
  runOmpScenario,
  withTierPrompts,
} from "./template-variants-helpers.js";
import { outcome } from "./test-env.js";
import { implementerVars } from "./tier-fallback-helpers.js";

afterEach(cleanupFixtureRoots);

describe("variant selector and addendum overlays (c-1bface6a68)", () => {
  it("selects initial, resumed, resumed-denovo and falls back to initial when absent", () => {
    const withAll = fixtureLibrary({ builtin: basePromptFiles() });
    expect(firstAskFragment(withAll, "implementer", "initial")).toBe(
      "implementer",
    );
    expect(firstAskFragment(withAll, "implementer", "resumed")).toBe(
      "top/resumed/implementer",
    );
    expect(firstAskFragment(withAll, "implementer", "resumed-denovo")).toBe(
      "top/resumed-denovo/implementer",
    );

    const onlyInitial = fixtureLibrary({
      builtin: { "top/initial/implementer.md": "VARIANT:initial" },
    });
    expect(firstAskFragment(onlyInitial, "implementer", "resumed")).toBe(
      "implementer",
    );
    expect(firstAskFragment(onlyInitial, "implementer", "resumed-denovo")).toBe(
      "implementer",
    );
  });

  it("blocks shipped resumed-denovo when a more specific layer supplies top/initial addendum", () => {
    const lib = fixtureLibrary({
      builtin: basePromptFiles(),
      repo: { "top/initial/implementer.addendum.md": "ADD:initial" },
    });
    expect(firstAskFragment(lib, "implementer", "resumed-denovo")).toBe(
      "implementer",
    );
    expect(lib.render("top/initial/implementer", {})).toContain("ADD:initial");

    const withVariantAddendum = fixtureLibrary({
      builtin: basePromptFiles(),
      repo: {
        "top/initial/implementer.addendum.md": "ADD:initial",
        "top/resumed-denovo/implementer.addendum.md": "ADD:denovo",
      },
    });
    expect(
      firstAskFragment(withVariantAddendum, "implementer", "resumed-denovo"),
    ).toBe("top/resumed-denovo/implementer");
    expect(
      withVariantAddendum.render("top/resumed-denovo/implementer", {}),
    ).toBe("VARIANT:resumed-denovo\n\nADD:denovo");
  });

  it("blocks both optional variants when an overrides layer supplies top/initial", () => {
    const lib = fixtureLibrary({
      builtin: basePromptFiles(),
      overrides: { implementer: "OVERRIDE:initial" },
    });
    expect(firstAskFragment(lib, "implementer", "resumed")).toBe("implementer");
    expect(firstAskFragment(lib, "implementer", "resumed-denovo")).toBe(
      "implementer",
    );
    expect(lib.render("implementer", {})).toBe("OVERRIDE:initial");
  });
});

describe("omp lost resume and lease timeout retry", () => {
  it("sends resumed-denovo with the same folder on lost resume", async () => {
    await runOmpScenario(
      "provider/resume-retry",
      "sess-old",
      basePromptFiles(),
      ({ calls, prompts, folder }) => {
        expect(calls).toHaveLength(2);
        expect(flag(calls[0]!, "--resume")).toBe("sess-old");
        expect(flag(calls[1]!, "--resume")).toBeUndefined();
        expect(prompts).toEqual([`VARIANT:resumed-denovo\n\nFOLDER:${folder}`]);
      },
    );
  }, 20_000);

  it("sends the shipped resumed-denovo implementer prompt on lost resume", async () => {
    await runOmpScenario(
      "provider/resume-retry",
      "sess-old",
      {},
      ({ calls, prompts, rendered }) => {
        expect(calls).toHaveLength(2);
        expect(flag(calls[0]!, "--resume")).toBe("sess-old");
        expect(flag(calls[1]!, "--resume")).toBeUndefined();
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain(
          lastRender(rendered, "top/resumed-denovo/implementer"),
        );
      },
    );
  }, 20_000);

  it("falls back to initial on omp lost resume when resumed-denovo is absent", async () => {
    const files = basePromptFiles();
    delete files["top/resumed-denovo/implementer.md"];
    await runOmpScenario(
      "provider/resume-retry",
      "sess-old",
      files,
      ({ prompts, folder }) => {
        expect(prompts).toEqual([`VARIANT:initial\n\nFOLDER:${folder}`]);
      },
    );
  }, 20_000);

  it("sends the resumed ask on omp lease-timeout retry that keeps the session", async () => {
    await runOmpScenario(
      "provider/lease-retry",
      "sess-lease",
      basePromptFiles(),
      ({ calls, prompts, folder }) => {
        expect(calls).toHaveLength(2);
        expect(flag(calls[0]!, "--resume")).toBe("sess-lease");
        expect(flag(calls[1]!, "--resume")).toBe("sess-lease");
        expect(prompts).toEqual([`VARIANT:resumed\n\nFOLDER:${folder}`]);
      },
    );
  }, 20_000);
});

describe("acpx no-session retry", () => {
  it("sends resumed then resumed-denovo with the same folder on retry", async () => {
    const stub = createAcpxStub();
    const harness = new AcpxHarness({
      retention: "short",
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: { agent: "agent-a", effort: { configId: "thought_level" } },
    });
    const { repo, runtime } = await makeHarnessRuntime(
      "agent-a",
      "fake-host/lamp-mini-free",
      harness,
      basePromptFiles(),
    );
    try {
      const folder = expectedFolder(runtime, IMPLEMENT_META);
      const timeouts = { responseMs: 0, noProgressMs: 10_000, abortMs: 30_000 };
      const first = await harness.turn({
        model: { id: "fake-host/lamp-mini-free" },
        cwd: repo.dir,
        prompt: "seed",
        timeouts,
      });
      stub.closeSession(first.session!.id);
      await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: repo.dir,
        meta: IMPLEMENT_META,
        vars: implementerVars,
        expectation: "any",
        session: first.session,
        repairTurns: 0,
        timeouts,
      });
      const sent = stub
        .records()
        .map((record) => record.prompt)
        .filter(
          (prompt): prompt is string => prompt?.startsWith("VARIANT:") === true,
        );
      expect(sent).toEqual([
        `VARIANT:resumed\n\nFOLDER:${folder}`,
        `VARIANT:resumed-denovo\n\nFOLDER:${folder}`,
      ]);
    } finally {
      cleanupFlowRepo(repo);
      stub.cleanup();
    }
  }, 20_000);
});

describe("declined session, fallback leg, and cleanliness-revision message", () => {
  it("renders resumed-denovo without re-offering a declined resumableRef session", async () => {
    await withTierPrompts(
      { harness: "a", model: "ma", fallbacks: [{ harness: "b", model: "mb" }] },
      {},
      async (t) => {
        const target = resolveTurn(t.runtime, "implementer", "implementer");
        const foreign = makeSession("b", "old-b", t.repo.dir, "mb");
        const resolved = await resolveResumableRef(
          t.runtime,
          foreign,
          target,
          "implement step",
        );
        expect(resolved).toEqual({ dropped: foreign });
        expect(
          await resumableRef(t.runtime, foreign, target, "implement step"),
        ).toBeUndefined();

        t.a.scriptResult({ stop: { kind: "infra", cause: "unavailable" } });
        t.b.script((req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "ok" }));
          return fakeTurnResult(req);
        });
        await runAgentTurn(t.runtime, {
          target,
          cwd: t.repo.dir,
          meta: IMPLEMENT_META,
          vars: implementerVars,
          expectation: "any",
          priorSessionDropped: resolved.dropped !== undefined,
        });
        expect(t.a.calls[0]!.session).toBeUndefined();
        expect(t.a.calls[0]!.prompt).toContain("VARIANT:resumed-denovo");
        expect(t.b.calls[0]!.session).toBeUndefined();
        expect(t.b.calls[0]!.prompt).toContain("VARIANT:resumed-denovo");
      },
    );
  });

  it("retries a refused resumed leg fresh with resumed-denovo", async () => {
    await withTierPrompts(
      { harness: "a", model: "ma" },
      { "top/messages/resume.md": "RESUME:fallback" },
      async (t) => {
        const target = resolveTurn(t.runtime, "implementer", "implementer");
        const session = makeSession("a", "old-a", t.repo.dir, "ma");
        t.a.script((req) =>
          fakeTurnResult(req, { stop: { kind: "refusal", details: "r" } }),
        );
        t.a.script((req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "ok" }));
          return fakeTurnResult(req);
        });
        await runAgentTurn(t.runtime, {
          target,
          cwd: t.repo.dir,
          meta: IMPLEMENT_META,
          vars: implementerVars,
          expectation: "any",
          session,
        });
        expect(t.a.calls).toHaveLength(2);
        expect(t.a.calls[0]!.session?.id).toBe("old-a");
        expect(t.a.calls[0]!.prompt).toContain("VARIANT:resumed");
        expect(t.a.calls[1]!.session).toBeUndefined();
        expect(t.a.calls[1]!.prompt).toContain("VARIANT:resumed-denovo");
      },
    );
  });

  it("renders resumed-denovo when the spec carries a droppedSession", async () => {
    await withTierPrompts({ harness: "a", model: "ma" }, {}, async (t) => {
      const target = resolveTurn(t.runtime, "implementer", "implementer");
      const droppedSession = makeSession("b", "old-b", t.repo.dir, "mb");
      t.a.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "ok" }));
        return fakeTurnResult(req);
      });
      await runAgentTurn(t.runtime, {
        target,
        cwd: t.repo.dir,
        meta: IMPLEMENT_META,
        vars: implementerVars,
        expectation: "any",
        droppedSession,
      });
      expect(t.a.calls[0]!.session).toBeUndefined();
      expect(t.a.calls[0]!.prompt).toContain("VARIANT:resumed-denovo");
    });
  });

  it("appends cleanliness-revision as a separate message on implementer turns only when set", async () => {
    await withTierPrompts({ harness: "a", model: "ma" }, {}, async (t) => {
      const target = resolveTurn(t.runtime, "implementer", "implementer");
      const makeRun = (cleanlinessRevision: boolean) =>
        ({
          runtime: t.runtime,
          task: task("a"),
          state: { phase: "implement", round: 1, cleanlinessRevision },
          step: {
            id: "implement",
            prompt: "implementer",
            alias: "implementer",
          },
          iteration: 1,
          target,
          turnCwd: t.repo.dir,
          ensured: { path: t.repo.dir, repos: [] },
          vars: implementerVars,
          baseHash: "base",
          lastCall: false,
          timeouts: silent,
        }) as unknown as Parameters<typeof runTurn>[0];

      t.a.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({ summary: "revision", changeSummary: "revised" }),
        );
        return fakeTurnResult(req);
      });
      const revisionRun = makeRun(true);
      await runTurn(revisionRun, trackedTarget(revisionRun));

      t.a.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({ summary: "normal", changeSummary: "normal" }),
        );
        return fakeTurnResult(req);
      });
      const normalRun = makeRun(false);
      await runTurn(normalRun, trackedTarget(normalRun));

      expect(t.a.calls[0]!.prompt).toContain("VARIANT:initial");
      expect(t.a.calls[0]!.prompt.endsWith("CAUSE:cleanliness-revision")).toBe(
        true,
      );
      expect(t.a.calls[1]!.prompt).not.toContain("CAUSE:cleanliness-revision");
    });
  });
});
