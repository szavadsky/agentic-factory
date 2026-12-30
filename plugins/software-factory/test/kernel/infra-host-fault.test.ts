import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import type { CheckResult } from "../../src/core/checks/types.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { logger } from "../../src/core/logger.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { isFaultDown } from "../../src/kernel/fault-policy.js";
import { infraPath } from "../../src/kernel/infra.js";
import {
  hostFaultFingerprint,
  isGateStartFailure,
} from "../../src/kernel/infra-fingerprint.js";
import { loadInfraHandling } from "../../src/kernel/infra-handling.js";
import { adjudicateInfraChecks } from "../../src/kernel/infra-verdict.js";
import { integrationExclusive } from "../../src/kernel/integration-lock.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  adjudicateGateChecks as adjudicate,
  timedOutCheck,
} from "./gate-fault-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function writeInfraYaml(
  goalDir: string,
  incident: Record<string, unknown>,
  gates: unknown[] = [],
): void {
  fs.writeFileSync(
    infraPath(goalDir),
    yaml.stringify({ gates, incident }),
    "utf8",
  );
}

const CAUSE_A =
  "Git shell /tmp resolves to C:\\wt\\a\\.cache\\gate, which is missing";
const CAUSE_B =
  "Git shell /tmp resolves to C:\\wt\\b\\.cache\\gate, which is missing";
const CAUSE_BETA = "beta scratch cache is missing";
const CAUSE_BETA_CHANGED = "beta scratch cache is corrupt";

function gateStartCheck(cause: string, name = "broken"): CheckResult {
  return {
    name,
    ok: false,
    summary: "exit 126",
    output: cause,
    fingerprint: "fp-start",
    details: { kind: "infra", cause },
  };
}

function killedCheck(
  signal = "SIGKILL",
  output = "",
  name = "tests",
): CheckResult {
  return {
    name,
    ok: false,
    summary: `killed by the host (${signal})`,
    output,
    fingerprint: "fp-killed",
    details: { kind: "infra" },
  };
}

async function setupAdjudication(
  incident: Record<string, unknown>,
  delayMs = 0,
) {
  const { repo, goalDir, goal } = setupFlowRepo({
    gates: [{ id: "broken", command: "exit 126" }],
  });
  let turns = 0;
  const harness = new FakeHarness({ id: "fake" });
  harness.script(
    async (req, ctx) => {
      turns += 1;
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      writeInfraYaml(goalDir, incident);
      ctx.writeOutcome(outcome({ summary: "infra verdict delivered" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "infra" }), fallback: true },
  );
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  return { repo, goalDir, runtime, infraTurns: () => turns };
}

describe("host-fault fingerprint adjudication", () => {
  it("fingerprints a 126 host fault by gates and normalised cause, never by slug or timeout", () => {
    expect(hostFaultFingerprint([gateStartCheck(CAUSE_A)])).toBe(
      '[["broken","git shell /tmp resolves to <path> which is missing"]]',
    );
    expect(hostFaultFingerprint([gateStartCheck(CAUSE_B)])).toBe(
      hostFaultFingerprint([gateStartCheck(CAUSE_A)]),
    );
    expect(hostFaultFingerprint([timedOutCheck()])).toBeUndefined();
    expect(
      hostFaultFingerprint([gateStartCheck(CAUSE_A), timedOutCheck()]),
    ).toBeUndefined();
    expect(isGateStartFailure(timedOutCheck())).toBe(false);
    expect(
      hostFaultFingerprint([
        gateStartCheck("a completely different scratch failure"),
      ]),
    ).not.toBe(hostFaultFingerprint([gateStartCheck(CAUSE_A)]));
  });

  it("fingerprints the complete unordered gate-cause set: reordering coalesces but a changed second cause does not", () => {
    const alpha = gateStartCheck(CAUSE_A, "alpha");
    const beta = gateStartCheck(CAUSE_BETA, "beta");
    const baseline = hostFaultFingerprint([alpha, beta]);
    expect(baseline).toBeDefined();
    expect(hostFaultFingerprint([beta, gateStartCheck(CAUSE_B, "alpha")])).toBe(
      baseline,
    );
    expect(
      hostFaultFingerprint([alpha, gateStartCheck(CAUSE_BETA_CHANGED, "beta")]),
    ).not.toBe(baseline);
    expect(
      hostFaultFingerprint([
        gateStartCheck(CAUSE_BETA, "alpha"),
        gateStartCheck(CAUSE_A, "beta"),
      ]),
    ).not.toBe(baseline);
    expect(
      hostFaultFingerprint([alpha, beta, gateStartCheck(CAUSE_A, "alpha")]),
    ).toBe(baseline);
  });

  it("runs exactly one infra turn for concurrent tasks sharing a 126 cause and caches the stop verdict", async () => {
    const { repo, runtime, infraTurns } = await setupAdjudication(
      { verdict: "infra", handling: "stop" },
      25,
    );
    try {
      const results = await Promise.all(
        (
          [
            ["a", CAUSE_A],
            ["b", CAUSE_B],
            ["c", CAUSE_A],
          ] as [string, string][]
        ).map(([slug, cause]) =>
          adjudicate(runtime, slug, [gateStartCheck(cause)]),
        ),
      );
      expect(infraTurns()).toBe(1);
      for (const result of results) {
        expect(result.infra).toBeDefined();
        expect(result.incident?.verdict).toBe("infra");
      }
      const d = await adjudicate(runtime, "d", [gateStartCheck(CAUSE_B)]);
      expect(d.infra).toBeDefined();
      expect(infraTurns()).toBe(1);
      const state = await loadInfraHandling(runtime.paths.recordsDir);
      expect(state.incidents).toHaveLength(1);
      expect(state.incidents[0]?.slug).toBeUndefined();
      expect(state.incidents[0]?.handling).toBe("stop");
      expect(state.incidents[0]?.gates).toEqual(["broken"]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("gives a changed second cause a fresh infra turn instead of the cached stop, while a reorder reuses it", async () => {
    const { repo, runtime, infraTurns } = await setupAdjudication({
      verdict: "infra",
      handling: "stop",
    });
    try {
      const first = await adjudicate(runtime, "a", [
        gateStartCheck(CAUSE_A, "alpha"),
        gateStartCheck(CAUSE_BETA, "beta"),
      ]);
      expect(first.infra).toBeDefined();
      expect(infraTurns()).toBe(1);
      const reordered = await adjudicate(runtime, "b", [
        gateStartCheck(CAUSE_BETA, "beta"),
        gateStartCheck(CAUSE_B, "alpha"),
      ]);
      expect(reordered.infra).toBeDefined();
      expect(infraTurns()).toBe(1);
      const changed = await adjudicate(runtime, "c", [
        gateStartCheck(CAUSE_A, "alpha"),
        gateStartCheck(CAUSE_BETA_CHANGED, "beta"),
      ]);
      expect(changed.infra).toBeDefined();
      expect(infraTurns()).toBe(2);
      const state = await loadInfraHandling(runtime.paths.recordsDir);
      expect(state.incidents).toHaveLength(2);
      expect(state.incidents.map((incident) => incident.slug)).toEqual([
        undefined,
        undefined,
      ]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("forwards an escalated host-fault concern only once per fingerprint", async () => {
    const { repo, runtime, infraTurns } = await setupAdjudication({
      verdict: "infra",
      handling: "escalate",
    });
    try {
      const a = await adjudicate(runtime, "a", [gateStartCheck(CAUSE_A)]);
      const b = await adjudicate(runtime, "b", [gateStartCheck(CAUSE_B)]);
      expect(infraTurns()).toBe(1);
      expect(a.infra).toBeDefined();
      expect(b.infra).toBeDefined();
      expect(
        (await runtime.store.listRecords()).filter(
          (r) => r.step === "infra" && r.actor === "script",
        ),
      ).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("shares one turn between a contained merge adjudication holding the lock and a concurrent lock-mode task", async () => {
    const { repo, runtime, infraTurns } = await setupAdjudication(
      { verdict: "infra", handling: "escalate" },
      25,
    );
    try {
      const mergePromise = integrationExclusive(runtime, () =>
        adjudicateInfraChecks(
          runtime,
          1,
          "merge-checks",
          runtime.paths.goalCheckout,
          [gateStartCheck(CAUSE_A)],
          new Set(),
          { slug: "b", round: 1, lock: false },
        ),
      );
      const taskPromise = adjudicate(runtime, "a", [gateStartCheck(CAUSE_B)]);
      const [merge, taskResult] = await Promise.all([
        mergePromise,
        taskPromise,
      ]);
      expect(infraTurns()).toBe(1);
      expect(merge.infra).toBeDefined();
      expect(taskResult.infra).toBeDefined();
      expect(taskResult.incident?.verdict).toBe("infra");
      expect(
        (await runtime.store.listRecords()).filter(
          (r) => r.step === "infra" && r.actor === "script",
        ),
      ).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("ends the host epoch on a clean gate run so the next failure gets a fresh turn", async () => {
    const { repo, runtime, infraTurns } = await setupAdjudication({
      verdict: "infra",
      handling: "stop",
    });
    try {
      const a = await adjudicate(runtime, "a", [gateStartCheck(CAUSE_A)]);
      expect(a.infra).toBeDefined();
      expect(infraTurns()).toBe(1);
      const clean = await adjudicate(runtime, "x", [
        {
          name: "broken",
          ok: true,
          summary: "pass",
          output: "",
          fingerprint: "fp-ok",
        },
      ]);
      expect(clean.infra).toBeUndefined();
      const b = await adjudicate(runtime, "b", [gateStartCheck(CAUSE_A)]);
      expect(b.infra).toBeDefined();
      expect(infraTurns()).toBe(2);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("records distinct rounds for serial infra turns queued on the integration lock", async () => {
    const { repo, runtime, infraTurns } = await setupAdjudication({
      verdict: "red",
    });
    try {
      await Promise.all([
        adjudicate(runtime, "a", [gateStartCheck(CAUSE_A, "alpha")]),
        adjudicate(runtime, "b", [gateStartCheck(CAUSE_BETA, "beta")]),
        adjudicate(runtime, "c", [gateStartCheck(CAUSE_BETA_CHANGED, "gamma")]),
      ]);
      expect(infraTurns()).toBe(3);
      const infraRecords = (await runtime.store.listRecords()).filter(
        (r) => r.step === "infra",
      );
      const agentRecords = infraRecords.filter((r) => r.actor === "agent");
      const rounds = agentRecords.map((r) => r.round).sort((x, y) => x - y);
      expect(agentRecords).toHaveLength(3);
      expect(rounds).toEqual([1, 2, 3]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("applies a cached red verdict without a second turn", async () => {
    const { repo, runtime, infraTurns } = await setupAdjudication({
      verdict: "red",
    });
    try {
      const a = await adjudicate(runtime, "a", [gateStartCheck(CAUSE_A)]);
      expect(a.infra).toBeUndefined();
      expect(a.checks[0]?.details).toMatchObject({ verdict: "red" });
      expect(
        (a.checks[0]?.details as Record<string, unknown> | undefined)?.kind,
      ).not.toBe("infra");
      const b = await adjudicate(runtime, "b", [gateStartCheck(CAUSE_B)]);
      expect(b.infra).toBeUndefined();
      expect(b.checks[0]?.details).toMatchObject({ verdict: "red" });
      expect(
        (b.checks[0]?.details as Record<string, unknown> | undefined)?.kind,
      ).not.toBe("infra");
      expect(infraTurns()).toBe(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("replays a cached retry per task so its own gate rerun still happens", async () => {
    const counter = path.join(makeTmp("factory-host-retry-"), "runs");
    const { repo, goalDir, goal } = setupFlowRepo({
      gates: [
        {
          id: "broken",
          command: `printf x >> ${shellQuote(counter)}; exit 126`,
        },
      ],
    });
    let turns = 0;
    const harness = new FakeHarness({ id: "fake" });
    harness.script(
      (req, ctx) => {
        turns += 1;
        writeInfraYaml(goalDir, { verdict: "infra", handling: "retry" });
        ctx.writeOutcome(outcome({ summary: "infra verdict delivered" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "infra" }), fallback: true },
    );
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const runs = () =>
      fs.existsSync(counter) ? fs.readFileSync(counter, "utf8").length : 0;
    try {
      const a = await adjudicate(runtime, "a", [gateStartCheck(CAUSE_A)]);
      expect(a.infra).toBeDefined();
      expect(turns).toBe(1);
      expect(runs()).toBe(2); // the gate run and its run alone
      const b = await adjudicate(runtime, "b", [gateStartCheck(CAUSE_B)]);
      expect(b.infra).toBeDefined();
      expect(turns).toBe(1);
      expect(runs()).toBe(4);
    } finally {
      cleanupFlowRepo(repo);
      removeTreeSync(path.dirname(counter));
    }
  });
});

describe("gate timeout and host-kill fault policy", () => {
  it("routes three identical gate timeouts through the fault policy: one infra turn and one down message", async () => {
    const { repo, runtime, infraTurns } = await setupAdjudication({
      verdict: "infra",
      handling: "stop",
    });
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    const sleeps: number[] = [];
    runtime.sleep = async (ms) => {
      sleeps.push(ms);
    };
    try {
      const a = await adjudicate(runtime, "a", [timedOutCheck("run 1 output")]);
      expect(a.infra).toBeDefined();
      expect(infraTurns()).toBe(0);
      expect(isFaultDown(runtime, "gate", "tests")).toBe(false);

      const b = await adjudicate(runtime, "b", [timedOutCheck("run 2 output")]);
      expect(b.infra).toBeDefined();
      expect(infraTurns()).toBe(0);
      expect(isFaultDown(runtime, "gate", "tests")).toBe(false);

      const c = await adjudicate(runtime, "c", [timedOutCheck("run 3 output")]);
      expect(c.infra).toBeDefined();
      expect(c.incident?.verdict).toBe("infra");
      expect(infraTurns()).toBe(1);
      expect(isFaultDown(runtime, "gate", "tests")).toBe(true);

      const d = await adjudicate(runtime, "d", [timedOutCheck("run 4 output")]);
      expect(d.infra).toBeDefined();
      expect(infraTurns()).toBe(1);
      expect(sleeps).toEqual([1_000, 2_000]);
      expect(
        warn.mock.calls.filter(([msg]) =>
          String(msg).includes('marked gate "tests" down'),
        ),
      ).toHaveLength(1);
    } finally {
      warn.mockRestore();
      cleanupFlowRepo(repo);
    }
  });

  it("routes three identical host kills through the fault policy: one infra turn and one down message", async () => {
    const { repo, runtime, infraTurns } = await setupAdjudication({
      verdict: "infra",
      handling: "escalate",
    });
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    runtime.sleep = async () => {};
    try {
      const [a, b, c] = await Promise.all([
        adjudicate(runtime, "a", [killedCheck("SIGKILL", "oom alpha")]),
        adjudicate(runtime, "b", [killedCheck("SIGKILL", "oom beta")]),
        adjudicate(runtime, "c", [killedCheck("SIGKILL", "oom gamma")]),
      ]);
      expect(a.infra).toBeDefined();
      expect(b.infra).toBeDefined();
      expect(c.infra).toBeDefined();
      expect(infraTurns()).toBe(1);
      expect(isFaultDown(runtime, "gate", "tests")).toBe(true);
      expect(
        warn.mock.calls.filter(([msg]) =>
          String(msg).includes('marked gate "tests" down'),
        ),
      ).toHaveLength(1);

      const d = await adjudicate(runtime, "d", [
        killedCheck("SIGKILL", "oom delta"),
      ]);
      expect(d.infra).toBeDefined();
      expect(infraTurns()).toBe(1);
      expect(
        warn.mock.calls.filter(([msg]) =>
          String(msg).includes('marked gate "tests" down'),
        ),
      ).toHaveLength(1);
    } finally {
      warn.mockRestore();
      cleanupFlowRepo(repo);
    }
  });
});
