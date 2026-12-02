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
const OMP_EFFORT = ["low", "medium", "high", "max"];

function withScouts(runYaml: string, scouts: string): string {
  return runYaml.replace("limits:", `${scouts}\nlimits:`);
}

function registerPreFlightPart19(): void {
  it("still refuses an unlisted plain omp model id", async () => {
    const f = await preflightFixture(SPLIT_HARNESSES);
    try {
      // Probe-less omp, so the injected catalog decides the model list.
      const harnesses = splitHarnesses(f, OMP_EFFORT);
      harnesses.set("omp", new FakeHarness({ id: "omp" }));
      const catalog: ModelCatalog = async (harness, model) =>
        !(harness === "omp" && model === "impl");
      const err = await preflightRefusal({
        ...f.input,
        harnesses,
        catalog,
      });
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.implementer.model",
          message: 'model "impl" is not listed by harness "omp"',
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("still refuses an @-prefixed model on a non-omp harness", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace("model: pm", 'model: "@free"'),
    );
    try {
      // Probe-less fake, so the injected catalog decides the model list.
      const harnesses = new Map<string, Harness>([
        ["fake", new FakeHarness({ id: "fake" })],
      ]);
      const catalog: ModelCatalog = async (_harness, model) =>
        model !== "@free";
      const err = await preflightRefusal({ ...f.input, harnesses, catalog });
      expect(err.findings.map((x) => x.key)).toContain("aliases.pm.model");
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart20(): void {
  it("checks scouts against omp, not the architect's harness", async () => {
    const f = await preflightFixture(
      withScouts(
        SPLIT_HARNESSES,
        "scouts: { model: scout-model, effort: max }",
      ),
    );
    try {
      const probed: string[] = [];
      const harnesses = splitHarnesses(f, OMP_EFFORT);
      const inner = harnesses.get("omp")!;
      const omp = new FakeHarness({ id: "omp" });
      omp.probe = async (model) => {
        probed.push(model.id);
        return inner.probe!(model);
      };
      harnesses.set("omp", omp);
      const catalog: ModelCatalog = async () => true;
      await preflight({
        ...f.input,
        harnesses,
        catalog,
      });
      expect(f.configs.run.scouts!.effort).toBe("max");
      expect(probed).toContain("scout-model");
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart21(): void {
  it("refuses a scouts model omp does not list, naming omp", async () => {
    const f = await preflightFixture(
      withScouts(SPLIT_HARNESSES, "scouts: { model: scout-model }"),
    );
    try {
      // The probe reports scout-model as unlisted (only impl is listed).
      const harnesses = splitHarnesses(f, OMP_EFFORT);
      const omp = new FakeHarness({ id: "omp" });
      omp.probe = async (model) =>
        model.id === "scout-model"
          ? { listed: false, available: ["impl"], effort: null }
          : {
              listed: true,
              available: ["impl"],
              effort: ["low", "medium", "high", "max"],
            };
      harnesses.set("omp", omp);
      const err = await preflightRefusal({ ...f.input, harnesses });
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "scouts.model",
          message:
            'model "scout-model" is not listed by harness "omp"; available models: impl',
        }),
      );
      expect(err.report).toContain('harness "omp"');
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart22(): void {
  it("refuses a scouts block when no alias or fallback runs on omp", async () => {
    const f = await preflightFixture(
      withScouts(RUN_HEAD_NO_HIGHEST, "scouts: { model: scout-model }"),
    );
    try {
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          file: path.join(f.repo.dir, ".factory/run.yaml"),
          key: "scouts",
          message: expect.stringContaining("no harness consumes it"),
        }),
      );
      expect(err.report).toContain('harness "omp"');
    } finally {
      f.repo.cleanup();
    }
  });

  it("accepts scouts when only a fallback tier runs on omp", async () => {
    const f = await preflightFixture(
      withScouts(
        SPLIT_HARNESSES.replace(
          "implementer: { harness: omp, model: impl }",
          "implementer: { harness: fake, model: impl, fallbacks: [{ harness: omp, model: impl-omp }] }",
        ),
        "scouts: { model: scout-model }",
      ),
    );
    try {
      const probed: string[] = [];
      const harnesses = splitHarnesses(f, OMP_EFFORT);
      const inner = harnesses.get("omp")!;
      const omp = new FakeHarness({ id: "omp" });
      omp.probe = async (model) => {
        probed.push(model.id);
        return inner.probe!(model);
      };
      harnesses.set("omp", omp);
      await preflight({ ...f.input, harnesses });
      expect(probed).toContain("scout-model");
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart23(): void {
  it("refuses a fallback on an unregistered harness", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "implementer: { harness: fake, model: impl }",
        "implementer: { harness: fake, model: impl, fallbacks: [{ harness: ghost, model: far }] }",
      ),
    );
    try {
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.implementer.fallbacks.0.harness",
        }),
      );
      expect(err.report).toContain('harness "ghost" is not registered');
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart24(): void {
  it("refuses a portability edge naming an unregistered harness", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "limits:",
        "portability:\n  - { from: ghost, to: fake }\n  - { from: fake, to: phantom }\nlimits:",
      ),
    );
    try {
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "portability.0.from",
          message: 'harness "ghost" is not registered (registered: fake)',
        }),
      );
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "portability.1.to",
          message: 'harness "phantom" is not registered (registered: fake)',
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart25(): void {
  it("validates each fallback effort against its own harness probe, never the alias's", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "implementer: { harness: fake, model: impl }",
        "implementer: { harness: fake, model: impl, effort: max, fallbacks: [{ harness: other, model: far, effort: high }, { harness: other, model: near }] }",
      ),
    );
    try {
      const harnesses = new Map(f.input.harnesses);
      harnesses.set(
        "other",
        new FakeHarness({ id: "other", probe: { effort: ["low", "high"] } }),
      );
      // The alias's max is not offered by "other": an inherited effort would
      // refuse this run, so passing pins the fallback's own (absent) effort.
      await preflight({ ...f.input, harnesses });
      const fallbacks = f.configs.run.aliases.implementer!.fallbacks!;
      expect(fallbacks[0]).toMatchObject({ harness: "other", effort: "high" });
      const second = fallbacks[1]!;
      expect("alias" in second).toBe(false);
      expect("model" in second ? second.effort : undefined).toBeUndefined();
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart26(): void {
  it("refuses a configured effort when the harness cannot probe one", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "implementer: { harness: fake, model: impl }",
        "implementer: { harness: plain, model: impl, effort: high }",
      ),
    );
    try {
      const harnesses = new Map(f.input.harnesses);
      harnesses.set("plain", new FakeHarness({ id: "plain" }));
      const err = await preflightRefusal({ ...f.input, harnesses });
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.implementer.effort",
          message:
            'effort "high" cannot be validated: harness "plain" does not report an effort surface for model "impl"',
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
}

describe("pre-flight", () => {
  registerPreFlightPart19();

  registerPreFlightPart20();

  registerPreFlightPart21();

  registerPreFlightPart22();

  registerPreFlightPart23();

  registerPreFlightPart24();

  registerPreFlightPart25();

  registerPreFlightPart26();
});
