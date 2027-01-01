import { describe, expect, it } from "bun:test";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { preflight } from "../../src/kernel/preflight.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { cause, task } from "./helpers.js";
import {
  RUN_HEAD_NO_HIGHEST,
  preflightFixture,
  preflightRefusal,
} from "./preflight-helpers.js";

const LEGACY_FLOW = `flows:
  custom-only:
    steps:
      - id: work
        prompt: implementer
        alias: unused-dead
        schema: implement
`;

const LEGACY_MISSING_PROMPT_FLOW = `flows:
  custom-only:
    steps:
      - id: work
        prompt: no-such-prompt
        alias: implementer
        schema: implement
`;

function runWithDeadLeg(): string {
  return RUN_HEAD_NO_HIGHEST.replace(
    "limits:",
    "  unused-dead: { harness: fake, model: unused-dead }\nlimits:",
  );
}

function deadLegHarness(): FakeHarness {
  return new FakeHarness({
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
}

describe("pre-flight counts flows named by live legacy task files", () => {
  it("refuses by name a dead role in a flow only a live legacy task file names", async () => {
    const f = await preflightFixture(runWithDeadLeg(), undefined, LEGACY_FLOW);
    try {
      await f.input.store.writeTask(task("legacy", { flow: "custom-only" }));
      const err = await preflightRefusal({
        ...f.input,
        harnesses: new Map([["fake", deadLegHarness()]]),
      });
      const finding = err.findings.find(
        (item) => item.key === "aliases.unused-dead",
      );
      expect(finding).toEqual(
        expect.objectContaining({
          key: "aliases.unused-dead",
          message: expect.stringContaining(
            'role "unused-dead" has no usable leg (flow "custom-only" step "work")',
          ),
        }),
      );
      expect(finding?.scope).toBe("blocking");
    } finally {
      f.repo.cleanup();
    }
  });

  it("refuses a missing alias a live legacy flow needs instead of warning", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST,
      undefined,
      LEGACY_FLOW,
    );
    try {
      await f.input.store.writeTask(task("legacy", { flow: "custom-only" }));
      const err = await preflightRefusal(f.input);
      const finding = err.findings.find(
        (item) => item.key === "aliases.unused-dead",
      );
      expect(finding).toEqual(
        expect.objectContaining({
          key: "aliases.unused-dead",
          message: 'required by flow "custom-only" step "work" but missing',
        }),
      );
      expect(finding?.scope).toBe("blocking");
    } finally {
      f.repo.cleanup();
    }
  });

  it("refuses a missing prompt a live legacy flow needs", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST,
      undefined,
      LEGACY_MISSING_PROMPT_FLOW,
    );
    try {
      await f.input.store.writeTask(task("legacy", { flow: "custom-only" }));
      const err = await preflightRefusal(f.input);
      const finding = err.findings.find(
        (item) => item.key === "required-prompt",
      );
      expect(finding).toEqual(
        expect.objectContaining({
          key: "required-prompt",
          message: expect.stringContaining('flow "custom-only" step "work"'),
        }),
      );
      expect(finding?.scope).toBe("blocking");
    } finally {
      f.repo.cleanup();
    }
  });

  it("does not refuse a flow no task type and no live task file names", async () => {
    const f = await preflightFixture(runWithDeadLeg(), undefined, LEGACY_FLOW);
    try {
      const result = await preflight({
        ...f.input,
        harnesses: new Map([["fake", deadLegHarness()]]),
      });
      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          alias: "unused-dead",
          leg: "aliases.unused-dead",
          primary: true,
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("does not refuse a flow named only by a terminal task file", async () => {
    const f = await preflightFixture(runWithDeadLeg(), undefined, LEGACY_FLOW);
    try {
      await f.input.store.writeTask(task("legacy", { flow: "custom-only" }));
      await f.input.store.appendRecord(
        scriptMeta(1, "cancel", { slug: "legacy" }),
        { ok: true, cause: cause("no longer wanted") },
      );
      const result = await preflight({
        ...f.input,
        harnesses: new Map([["fake", deadLegHarness()]]),
      });
      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          alias: "unused-dead",
          leg: "aliases.unused-dead",
          primary: true,
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
});
