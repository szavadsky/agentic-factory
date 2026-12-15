import { describe, expect, it } from "bun:test";
import path from "node:path";
import { FakeHarness } from "../../src/harness/fake/index.js";
import type { Harness } from "../../src/harness/types.js";
import { type ModelCatalog, preflight } from "../../src/kernel/preflight.js";
import {
  RUN_HEAD_NO_HIGHEST,
  SPLIT_HARNESSES,
  preflightFixture,
  preflightRefusal,
  splitHarnesses,
} from "./preflight-helpers.js";

/** The omp effort ladder for the split-harness cases. */
const OMP_EFFORT = ["low", "medium", "high", "max", "auto"];

function registerPreFlightPart9(): void {
  it("refuses a follow-up on a trivial-flow step, naming the step", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST,
      undefined,
      "flows:\n  just-implement:\n    steps:\n      - id: implement\n        prompt: implementer\n        alias: implementer\n        followUp: { mode: de-novo }\n      - id: resolve\n        prompt: steward\n        alias: steward\n",
    );
    try {
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual({
        file: path.join(f.repo.dir, ".factory", "process.yaml"),
        key: "flows.just-implement.steps.implement.followUp",
        message:
          'step "implement" of flow "just-implement" declares a follow-up, but a trivial task implements in the front\'s session and never follows up',
      });
    } finally {
      f.repo.cleanup();
    }
  });

  it("accepts a follow-up on a flow that runs its own steps", async () => {
    const f = await preflightFixture();
    try {
      f.configs.process.flows["implement-review"]!.steps[0]!.followUp = {
        mode: "different-model",
        alias: "implementer-b",
      };
      await expect(preflight(f.input)).resolves.toBeDefined();
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart10(): void {
  for (const [step, alias] of [
    ["packprep", "pack-preparer"],
    ["plancheck", "plan-checker"],
  ] as const) {
    it(`refuses the missing ${alias} alias its boundary step names`, async () => {
      const f = await preflightFixture();
      try {
        delete f.configs.run.aliases[alias];
        const err = await preflightRefusal(f.input);
        expect(err.findings).toContainEqual({
          file: path.join(f.repo.dir, ".factory/run.yaml"),
          key: `aliases.${alias}`,
          message: `required by boundary step "${step}" but missing`,
        });
        expect(err.report).toContain(`aliases.${alias}`);
        expect(err.report).toContain(`boundary step "${step}"`);
      } finally {
        f.repo.cleanup();
      }
    });
  }

  it("refuses the missing plan reviewer alias the architecture flow names", async () => {
    const f = await preflightFixture();
    try {
      delete f.configs.run.aliases["plan-reviewer"];
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual({
        file: path.join(f.repo.dir, ".factory/run.yaml"),
        key: "aliases.plan-reviewer",
        message: "required by architecture reviewer but missing",
      });
      expect(err.report).toContain("architecture reviewer");
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart11(): void {
  it("requires only the aliases process config names, not role names", async () => {
    const f = await preflightFixture();
    try {
      // The PM, tester and front boundaries name `escalation`; the role names
      // `pm` and `front` are not required, so removing them changes nothing.
      f.configs.process.boundary.pm = { prompt: "pm", alias: "escalation" };
      f.configs.process.boundary.tester = {
        prompt: "tester",
        alias: "escalation",
      };
      f.configs.process.boundary.front = {
        prompt: "front",
        alias: "escalation",
      };
      f.configs.run.aliases.escalation = { harness: "fake", model: "esc" };
      // The shipped scout names pm; this test narrows the ingestion sequence
      // to the builtin steps so only the boundaries name aliases.
      f.configs.process.ingestion = [{ id: "branch" }, { id: "front" }];
      delete f.configs.run.aliases.pm;
      await preflight(f.input);
      expect(f.configs.run.aliases.architect!.effort).toBe("max");
      expect(f.configs.run.aliases.front).toBeUndefined();
    } finally {
      f.repo.cleanup();
    }
  });

  it.skipIf(process.platform === "win32")(
    "refuses an effort level the model does not accept",
    async () => {
      const f = await preflightFixture(
        RUN_HEAD_NO_HIGHEST.replace("effort: max", "effort: ultra"),
      );
      try {
        const err = await preflightRefusal(f.input);
        expect(err.findings).toContainEqual(
          expect.objectContaining({
            key: "aliases.architect.effort",
            file: expect.stringContaining(".factory/run.yaml"),
          }),
        );
        expect(err.report).toContain('effort "ultra" is not supported');
        expect(err.report).toContain("low, high, max");
      } finally {
        f.repo.cleanup();
      }
    },
  );
}

function registerPreFlightPart12(): void {
  it("refuses a model the harness does not list and a missing fallback", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace("model: pm", "model: ghost").replace(
        "model: arch",
        "model: arch, fallbacks: [{ model: gone/model }]",
      ),
    );
    try {
      // Probe-less, so the injected catalog decides the model list.
      const harnesses = new Map<string, Harness>([
        ["fake", new FakeHarness({ id: "fake" })],
      ]);
      const catalog: ModelCatalog = async (_harness, model) =>
        model !== "ghost" && model !== "gone/model";
      const err = await preflightRefusal({ ...f.input, harnesses, catalog });
      const keys = err.findings.map((x) => x.key);
      expect(keys).toContain("aliases.pm.model");
      expect(keys).toContain("aliases.architect.fallbacks.0.model");
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart13(): void {
  it("validates a cross-harness fallback against its own harness", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "implementer: { harness: fake, model: impl }",
        "implementer: { harness: fake, model: impl, fallbacks: [{ harness: other, model: far }] }",
      ),
    );
    try {
      const harnesses = new Map(f.input.harnesses);
      harnesses.set("other", new FakeHarness({ id: "other" }));
      const catalog: ModelCatalog = async (harness, model) =>
        !(harness === "other" && model === "far");
      const err = await preflightRefusal({ ...f.input, harnesses, catalog });
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.implementer.fallbacks.0.model",
          message: 'fallback "far" is not listed by harness "other"',
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart14(): void {
  it("passes an @-prefixed omp alias the catalog does not list", async () => {
    const f = await preflightFixture(
      SPLIT_HARNESSES.replace("model: impl }", 'model: "@free" }'),
    );
    try {
      const seen: string[] = [];
      const catalog: ModelCatalog = async (harness, model) => {
        seen.push(`${harness}/${model}`);
        return model !== "@free";
      };
      await preflight({
        ...f.input,
        harnesses: splitHarnesses(f, OMP_EFFORT),
        catalog,
      });
      expect(f.configs.run.aliases.implementer!.effort).toBeUndefined();
      expect(seen).not.toContain("omp/@free");
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart15(): void {
  it("passes auto on an @-prefixed omp alias", async () => {
    const f = await preflightFixture(
      SPLIT_HARNESSES.replace(
        "model: impl }",
        'model: "@free", effort: auto }',
      ),
    );
    try {
      const catalog: ModelCatalog = async (_harness, model) =>
        model !== "@free";
      await preflight({
        ...f.input,
        harnesses: splitHarnesses(f, OMP_EFFORT),
        catalog,
      });
      expect(f.configs.run.aliases.implementer!.effort).toBe("auto");
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart16(): void {
  it("refuses an unlisted level on an @-prefixed omp alias", async () => {
    const f = await preflightFixture(
      SPLIT_HARNESSES.replace(
        "model: impl }",
        'model: "@free", effort: highest }',
      ),
    );
    try {
      const err = await preflightRefusal({
        ...f.input,
        harnesses: splitHarnesses(f, OMP_EFFORT),
      });
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          file: f.configs.files?.run,
          key: "aliases.implementer.effort",
          message:
            'effort "highest" is not supported; model accepts: low, medium, high, max, auto',
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart17(): void {
  it("refuses an unlisted level on a plain omp model", async () => {
    const f = await preflightFixture(
      SPLIT_HARNESSES.replace("model: impl }", "model: impl, effort: ultra }"),
    );
    try {
      const err = await preflightRefusal({
        ...f.input,
        harnesses: splitHarnesses(f, OMP_EFFORT),
      });
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.implementer.effort",
          message:
            'effort "ultra" is not supported; model accepts: low, medium, high, max, auto',
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart18(): void {
  it("validates a literal level on a plain omp model through its probe", async () => {
    const f = await preflightFixture(
      SPLIT_HARNESSES.replace("model: impl }", "model: impl, effort: max }"),
    );
    try {
      const seen: string[] = [];
      const catalog: ModelCatalog = async (harness, model) => {
        seen.push(`${harness}/${model}`);
        return true;
      };
      await preflight({
        ...f.input,
        harnesses: splitHarnesses(f, OMP_EFFORT),
        catalog,
      });
      // The live probe answers for a probed harness; the catalog is the
      // fallback for probe-less ones.
      expect(seen).not.toContain("omp/impl");
      expect(f.configs.run.aliases.implementer?.effort).toBe("max");
    } finally {
      f.repo.cleanup();
    }
  });

  it("accepts auto on a plain omp model when the probe reports it", async () => {
    const f = await preflightFixture(
      SPLIT_HARNESSES.replace("model: impl }", "model: impl, effort: auto }"),
    );
    try {
      const catalog: ModelCatalog = async () => true;
      await preflight({
        ...f.input,
        harnesses: splitHarnesses(f, OMP_EFFORT),
        catalog,
      });
      expect(f.configs.run.aliases.implementer!.effort).toBe("auto");
    } finally {
      f.repo.cleanup();
    }
  });
}

describe("pre-flight", () => {
  registerPreFlightPart9();

  registerPreFlightPart10();

  registerPreFlightPart11();

  registerPreFlightPart12();

  registerPreFlightPart13();

  registerPreFlightPart14();

  registerPreFlightPart15();

  registerPreFlightPart16();

  registerPreFlightPart17();

  registerPreFlightPart18();

  registerPreFlightPart19();

  registerPreFlightPart20();
});

function registerPreFlightPart19(): void {
  it("warns, not refuses, when the role's only leg fails auth", async () => {
    const f = await preflightFixture();
    try {
      const fake = new FakeHarness({
        id: "fake",
        probe: { effort: ["low", "high", "max"] },
        auth: (model) =>
          model.id === "impl-b"
            ? { ok: false, details: "401 Unauthorized: invalid api key" }
            : { ok: true },
      });
      const harnesses = new Map(f.input.harnesses);
      harnesses.set("fake", fake);
      const result = await preflight({ ...f.input, harnesses });
      expect(result.warnings).toEqual([
        expect.objectContaining({
          alias: "implementer-b",
          leg: "aliases.implementer-b",
          primary: true,
        }),
      ]);
      expect(fake.calls).toEqual([]);
    } finally {
      f.repo.cleanup();
    }
  });

  it("refuses a leg whose auth reports a missing credential", async () => {
    const f = await preflightFixture();
    try {
      const fake = new FakeHarness({
        id: "fake",
        probe: { effort: ["low", "high", "max"] },
        auth: () => ({
          ok: false,
          details: "No active credential found",
          fault: "config",
        }),
      });
      const harnesses = new Map(f.input.harnesses);
      harnesses.set("fake", fake);
      const err = await preflightRefusal({ ...f.input, harnesses });
      expect(err.findings).toContainEqual(
        expect.objectContaining({ key: "aliases.pm.auth" }),
      );
      expect(fake.calls).toEqual([]);
    } finally {
      f.repo.cleanup();
    }
  });

  it("warns when an explicit transient auth fault fails", async () => {
    const f = await preflightFixture();
    try {
      const fake = new FakeHarness({
        id: "fake",
        probe: { effort: ["low", "high", "max"] },
        auth: () => ({
          ok: false,
          details: "Unauthorized: invalid api key",
          fault: "transient",
        }),
      });
      const harnesses = new Map(f.input.harnesses);
      harnesses.set("fake", fake);
      const result = await preflight({ ...f.input, harnesses });
      expect(result.warnings.length).toBeGreaterThan(0);
      expect(fake.calls).toEqual([]);
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart20(): void {
  it("warns about a fallback leg whose auth fails and does not refuse", async () => {
    const f = await preflightFixture();
    try {
      const pm = f.configs.run.aliases.pm;
      if (!pm) throw new Error("fixture has no pm alias");
      pm.fallbacks = [{ model: "pm-backup" }];
      const fake = new FakeHarness({
        id: "fake",
        probe: { effort: ["low", "high", "max"] },
        auth: (model) =>
          model.id === "pm-backup"
            ? { ok: false, details: "expired credential" }
            : { ok: true },
      });
      const harnesses = new Map(f.input.harnesses);
      harnesses.set("fake", fake);
      const result = await preflight({ ...f.input, harnesses });
      expect(result.warnings).toEqual([
        expect.objectContaining({
          alias: "pm",
          leg: "aliases.pm.fallbacks.0",
          primary: false,
        }),
      ]);
      expect(fake.calls).toEqual([]);
    } finally {
      f.repo.cleanup();
    }
  });
}
