import { describe, expect, it } from "bun:test";
import { FakeHarness } from "../../src/harness/fake/index.js";
import type { Harness } from "../../src/harness/types.js";
import { preflight } from "../../src/kernel/preflight.js";
import {
  RUN_HEAD_NO_HIGHEST,
  SPLIT_HARNESSES,
  rejectModels,
  preflightFixture,
  preflightRefusal,
  splitHarnesses,
} from "./preflight-helpers.js";

/** The worker effort ladder for the split-harness cases. */
const WORKER_EFFORT = ["low", "medium", "high", "max"];

function registerPreFlightPart19(): void {
  it("still refuses an unlisted plain worker model id", async () => {
    const f = await preflightFixture(SPLIT_HARNESSES);
    try {
      const harnesses = splitHarnesses(f, WORKER_EFFORT);
      harnesses.set("worker", rejectModels("worker", ["implementer"]));
      const err = await preflightRefusal({
        ...f.input,
        harnesses,
      });
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.implementer.model",
          message:
            'model "implementer" is not listed by harness "worker"; available models: none',
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("still refuses an @-prefixed model on a harness whose probe refuses it", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace("model: pm", 'model: "@free"'),
    );
    try {
      const harnesses = new Map<string, Harness>([
        ["fake", rejectModels("fake", ["@free"])],
      ]);
      const err = await preflightRefusal({ ...f.input, harnesses });
      expect(err.findings.map((x) => x.key)).toContain("aliases.pm.model");
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart23(): void {
  it("refuses a fallback on an unregistered harness", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "implementer: { harness: fake, model: implementer }",
        "implementer: { harness: fake, model: implementer, fallbacks: [{ harness: ghost, model: far }] }",
      ),
    );
    try {
      const result = await preflight(f.input);
      expect(result.findingWarnings).toContainEqual(
        expect.objectContaining({
          key: "aliases.implementer.fallbacks.0.harness",
          message: expect.stringContaining('harness "ghost" is not registered'),
          scope: "warning",
        }),
      );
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
      const result = await preflight(f.input);
      expect(result.findingWarnings).toContainEqual(
        expect.objectContaining({
          key: "portability.0.from",
          message: 'harness "ghost" is not registered (registered: fake)',
          scope: "warning",
        }),
      );
      expect(result.findingWarnings).toContainEqual(
        expect.objectContaining({
          key: "portability.1.to",
          message: 'harness "phantom" is not registered (registered: fake)',
          scope: "warning",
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
        "implementer: { harness: fake, model: implementer }",
        "implementer: { harness: fake, model: implementer, effort: max, fallbacks: [{ harness: other, model: far, effort: high }, { harness: other, model: near }] }",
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
        "implementer: { harness: fake, model: implementer }",
        "implementer: { harness: plain, model: implementer, effort: high }",
      ),
    );
    try {
      const harnesses = new Map(f.input.harnesses);
      harnesses.set("plain", new FakeHarness({ id: "plain" }));
      const result = await preflight({ ...f.input, harnesses });
      expect(result.findingWarnings).toContainEqual(
        expect.objectContaining({
          key: "aliases.implementer.effort",
          message:
            'effort "high" cannot be validated: harness "plain" does not report an effort surface for model "implementer"',
          scope: "warning",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
}

describe("pre-flight", () => {
  registerPreFlightPart19();

  registerPreFlightPart23();

  registerPreFlightPart24();

  registerPreFlightPart25();

  registerPreFlightPart26();
});
