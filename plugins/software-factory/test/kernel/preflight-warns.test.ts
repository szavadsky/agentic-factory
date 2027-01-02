import { describe, expect, it } from "bun:test";
import path from "node:path";
import { statusGoal } from "../../src/cli/commands.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import type { Harness } from "../../src/harness/types.js";
import { runGoal } from "../../src/kernel/launch.js";
import { PreflightError, preflight } from "../../src/kernel/preflight.js";
import { createAcpxStub } from "../harness/acpx-stub.js";
import { testPriceSource } from "../helpers/price-source.js";
import {
  cleanup,
  DEFAULT_RUN_YAML,
  doneHarness,
  makeGoal,
} from "./e2e-helpers.js";
import {
  RUN_HEAD_NO_HIGHEST,
  preflightFixture,
  preflightRefusal,
  writeOverlay,
} from "./preflight-helpers.js";

const PROBE_TIMEOUT_MODEL = "fake-digest";
const OFF_STEP_MODEL = "fake-tester-off";

const RUN_WITHOUT_PACK_PREPARER = RUN_HEAD_NO_HIGHEST.replace(
  "  pack-preparer: { harness: fake, model: pack-preparer }\n",
  "",
);

const PACK_PREP_STEP_YAML = `        - id: packprep
          prompt: pack-preparer
          alias: pm
          preparesPack: true
`;

const ARCHITECTURE_ALL_PACK_PREP = `architecture:
  flows:
    - when: [initial]
      steps:
${PACK_PREP_STEP_YAML}        - id: architect
        - id: planreview
        - id: pm
    - when: [concerns]
      steps:
${PACK_PREP_STEP_YAML}        - id: architect
        - id: planreview
        - id: pm
`;

const ARCHITECTURE_ONE_FLOW_PACK_PREP = `architecture:
  flows:
    - when: [initial]
      steps:
${PACK_PREP_STEP_YAML}        - id: architect
        - id: planreview
        - id: pm
    - when: [concerns]
      steps:
        - id: architect
        - id: planreview
        - id: pm
`;

function probeTimeoutHarness(): FakeHarness {
  const fake = doneHarness();
  fake.probe = async (model) => {
    if (model.id === PROBE_TIMEOUT_MODEL)
      throw new Error("model probe timed out");
    return { listed: true, available: [], effort: null };
  };
  fake.auth = async (model) =>
    model.id === OFF_STEP_MODEL
      ? { ok: false, details: "No active credential found", fault: "config" }
      : { ok: true };
  return fake;
}

async function launchWithWarnings(): Promise<{
  stop: string;
  warnings: string[];
}> {
  const goal = makeGoal({
    runYaml: `${DEFAULT_RUN_YAML.replace(
      "semaphores:",
      `  tester-off: { harness: fake, model: ${OFF_STEP_MODEL} }\nsemaphores:`,
    )}retiredSetting: true\n`,
    processYaml: "boundary:\n  tester: { prompt: tester, alias: tester-off }\n",
  });
  try {
    const fake = probeTimeoutHarness();
    const result = await runGoal({
      repo: goal.repo.dir,
      goal: "demo",
      iterations: 1,
      harnesses: { fake },
      priceSource: testPriceSource(goal.repo.dir),
    });
    const status = await statusGoal(goal.repo.dir, "demo");
    return { stop: result.stop, warnings: status.preflightWarnings };
  } finally {
    cleanup(goal);
  }
}

describe("pre-flight warns instead of refusing", () => {
  it("launches with an unknown key, a logged-out off-step alias, and a probe timeout as warnings", async () => {
    const { stop, warnings } = await launchWithWarnings();
    expect(stop).toBe("done");
    expect(
      warnings.some(
        (warning) =>
          warning.includes("retiredSetting") && warning.includes("unknown key"),
      ),
    ).toBe(true);
    expect(
      warnings.some(
        (warning) =>
          warning.includes('alias "tester-off"') &&
          warning.includes("No active credential found"),
      ),
    ).toBe(true);
    expect(
      warnings.some((warning) =>
        warning.includes("cannot probe model: model probe timed out"),
      ),
    ).toBe(true);
  });

  it("refuses a needed role by name when every leg is logged out", async () => {
    const goal = makeGoal({
      runYaml: DEFAULT_RUN_YAML.replace(
        "  pm: { harness: fake, model: fake-pm }",
        "  pm: { harness: fake, model: fake-pm, fallbacks: [{ model: fake-pm-backup }] }",
      ),
    });
    try {
      const fake = new FakeHarness({ id: "fake" });
      fake.probe = async () => ({
        listed: true,
        available: [],
        effort: null,
      });
      fake.auth = async (model) =>
        model.id === "fake-pm" || model.id === "fake-pm-backup"
          ? {
              ok: false,
              details: "No active credential found",
              fault: "config",
            }
          : { ok: true };
      const failed = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake },
        priceSource: testPriceSource(goal.repo.dir),
      }).catch((err) => err);
      expect(failed).toBeInstanceOf(PreflightError);
      const error = failed as PreflightError;
      expect(error.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.pm",
          message: expect.stringContaining('role "pm" has no usable leg'),
        }),
      );
      const keys = error.findings.map((finding) => finding.key);
      expect(keys).toContain("aliases.pm.auth");
      expect(keys).toContain("aliases.pm.fallbacks.0.auth");
      expect(error.report).toContain('role "pm"');
      expect(fake.calls).toEqual([]);
    } finally {
      cleanup(goal);
    }
  });

  it("warns when a needed role has a logged-out leg behind a live fallback", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "pm: { harness: fake, model: pm }",
        "pm: { harness: fake, model: pm, fallbacks: [{ model: pm-ok }] }",
      ),
    );
    try {
      const fake = new FakeHarness({
        id: "fake",
        probe: { effort: ["low", "high", "max"] },
        auth: (model) =>
          model.id === "pm"
            ? {
                ok: false,
                details: "No active credential found",
                fault: "config",
              }
            : { ok: true },
      });
      const result = await preflight({
        ...f.input,
        harnesses: new Map([["fake", fake]]),
      });
      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          alias: "pm",
          leg: "aliases.pm",
          primary: true,
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("warns about dead alternates, escalations and unused aliases without refusing", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "limits:",
        "  implementer-alt: { harness: fake, model: alt }\n  escalation-off: { harness: fake, model: esc }\n  unused-alias: { harness: fake, model: unused }\nlimits:",
      ),
    );
    try {
      f.configs.process.flows["implement-review"]!.steps[0]!.alternates = [
        "implementer-alt",
      ];
      f.configs.process.flows["implement-review"]!.steps[2]!.escalation = {
        afterLaunches: 2,
        alias: "escalation-off",
      };
      const dead = new Set(["alt", "esc", "unused"]);
      const fake = new FakeHarness({
        id: "fake",
        probe: { effort: ["low", "high", "max"] },
        auth: (model) =>
          dead.has(model.id)
            ? {
                ok: false,
                details: "No active credential found",
                fault: "config",
              }
            : { ok: true },
      });
      const result = await preflight({
        ...f.input,
        harnesses: new Map([["fake", fake]]),
      });
      const warned = result.warnings.map((warning) => warning.alias);
      expect(warned).toContain("implementer-alt");
      expect(warned).toContain("escalation-off");
      expect(warned).toContain("unused-alias");
    } finally {
      f.repo.cleanup();
    }
  });

  it("warns for an off tester prompt and still refuses an active role's broken prompt", async () => {
    const goal = makeGoal();
    const priceSource = testPriceSource(goal.repo.dir);
    writeOverlay(
      goal.repo.dir,
      "prompts/top/initial/tester.md",
      "Tester sees {{ no_such_variable }}.\n",
    );
    goal.repo.commit("broken off tester prompt");
    try {
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: doneHarness() },
        priceSource,
      });
      expect(result.stop).toBe("done");
      const status = await statusGoal(goal.repo.dir, "demo", { priceSource });
      expect(
        status.preflightWarnings.filter(
          (warning) =>
            warning.includes('boundary step "tester"') &&
            warning.includes("no_such_variable"),
        ),
      ).toHaveLength(1);
    } finally {
      cleanup(goal);
    }

    const active = await preflightFixture();
    const file = writeOverlay(
      active.repo.dir,
      "prompts/top/initial/implementer.md",
      "Implementer sees {{ no_such_variable }}.\n",
    );
    active.repo.commit("broken active prompt");
    try {
      const err = await preflightRefusal(active.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          file,
          key: "required-prompt",
          message: expect.stringContaining("no_such_variable"),
        }),
      );
    } finally {
      active.repo.cleanup();
    }
  });

  it("launches with a warning for a missing pack-preparer alias when every architecture flow prepares its pack", async () => {
    const goal = makeGoal({
      runYaml: DEFAULT_RUN_YAML.replace(
        "  pack-preparer: { harness: fake, model: fake-pack-preparer }\n",
        "",
      ),
      processYaml: ARCHITECTURE_ALL_PACK_PREP,
    });
    try {
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: doneHarness() },
        priceSource: testPriceSource(goal.repo.dir),
      });
      expect(result.stop).toBe("done");
      const status = await statusGoal(goal.repo.dir, "demo");
      expect(status.preflightWarnings).toContainEqual(
        expect.stringContaining(
          'aliases.pack-preparer: required by boundary step "packprep" but missing',
        ),
      );
    } finally {
      cleanup(goal);
    }
  });

  it("still refuses a missing pack-preparer alias when one architecture flow lacks a pack-preparing step", async () => {
    const f = await preflightFixture(
      RUN_WITHOUT_PACK_PREPARER,
      undefined,
      ARCHITECTURE_ONE_FLOW_PACK_PREP,
    );
    try {
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.pack-preparer",
          message: expect.stringContaining(
            'required by boundary step "packprep" but missing',
          ),
        }),
      );
      expect(
        err.findings.find((finding) => finding.key === "aliases.pack-preparer")
          ?.scope,
      ).toBe("blocking");
    } finally {
      f.repo.cleanup();
    }
  });

  it("warns without refusing about a dead alias and missing prompt in a task flow no task type names", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "limits:",
        "  unused-dead: { harness: fake, model: unused-dead }\nlimits:",
      ),
      undefined,
      `flows:
  custom-only:
    steps:
      - id: work
        prompt: no-such-prompt
        alias: unused-dead
        schema: implement
        unfinishedPrompt: unfinished-turn
`,
    );
    try {
      const fake = new FakeHarness({
        id: "fake",
        probe: { effort: ["low", "high", "max"] },
        auth: (model) =>
          model.id === "unused-dead"
            ? {
                ok: false,
                details: "No active credential found",
                fault: "config",
              }
            : { ok: true },
      });
      const result = await preflight({
        ...f.input,
        harnesses: new Map([["fake", fake]]),
      });
      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          alias: "unused-dead",
          leg: "aliases.unused-dead",
          primary: true,
        }),
      );
      expect(result.promptFindings).toContainEqual(
        expect.objectContaining({
          key: "required-prompt",
          scope: "prompt-contract",
          message: expect.stringContaining('flow "custom-only" step "work"'),
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("still refuses a dead role on the active implement-review flow", async () => {
    const f = await preflightFixture();
    try {
      const fake = new FakeHarness({
        id: "fake",
        probe: { effort: ["low", "high", "max"] },
        auth: (model) =>
          model.id === "implementer"
            ? {
                ok: false,
                details: "No active credential found",
                fault: "config",
              }
            : { ok: true },
      });
      const err = await preflightRefusal({
        ...f.input,
        harnesses: new Map([["fake", fake]]),
      });
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.implementer",
          message: expect.stringContaining(
            'role "implementer" has no usable leg',
          ),
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
});

describe("pre-flight acpx credential probes", () => {
  it("refuses a needed role when an acpx model probe fails on missing credentials", async () => {
    const stub = createAcpxStub({
      models: [{ id: "model-a", effort: [] }],
      sessionsNewError:
        "missing credential for agent fake-harness: no credential configured",
    });
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "  pm: { harness: fake, model: pm }",
        "  pm: { harness: fake-harness, model: model-a }",
      ),
    );
    try {
      const harnesses = new Map<string, Harness>(f.input.harnesses);
      harnesses.set(
        "fake-harness",
        new AcpxHarness({
          retention: "short",
          id: "fake-harness",
          binary: stub.binary,
          sessionDir: path.dirname(stub.binary),
          acpx: { agent: "fake-harness" },
        }),
      );
      const err = await preflightRefusal({
        ...f.input,
        harnesses,
        baseGates: false,
      });
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.pm",
          message: expect.stringContaining('role "pm" has no usable leg'),
        }),
      );
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.pm.auth",
          message: expect.stringContaining("missing credential"),
        }),
      );
      expect(
        stub
          .invocations()
          .filter((args) => args.includes("sessions") && args.includes("new")),
      ).toHaveLength(1);
    } finally {
      stub.cleanup();
      f.repo.cleanup();
    }
  });
});
