import { describe, expect, it } from "bun:test";
import os from "node:os";
import path from "node:path";
import { devCicdGateName } from "../../src/kernel/dev-cicd-flaky.js";
import type { GateConfig, KernelRuntime } from "../../src/kernel/types.js";

/** Minimal runtime: the gate name resolves only from the configured gates. */
function runtimeWithGates(gates: readonly GateConfig[]): KernelRuntime {
  return {
    store: {
      goalDir: path.join(os.tmpdir(), "dev-cicd-gate-name-missing-goal"),
    },
    configs: { repo: { gates } },
  } as unknown as KernelRuntime;
}

function gateName(
  gates: readonly GateConfig[],
  concern: { summary: string; evidence?: string } = {
    summary: "suite times out on a loaded runner",
  },
): string {
  return devCicdGateName(runtimeWithGates(gates), concern);
}

describe("devCicdGateName catalog fallback", () => {
  it("resolves the fast tests gate for an unnamed concern", () => {
    expect(
      gateName([
        { id: "lint", command: "bun lint" },
        { id: "tests", command: "bun test" },
      ]),
    ).toBe("tests");
  });

  it("prefers a fast JUnit gate over a slow named tests gate", () => {
    expect(
      gateName([
        { id: "tests", command: "bun test", tier: "slow" },
        {
          id: "unit",
          command: "bun unit",
          format: { junit: "reports/unit.xml" },
        },
      ]),
    ).toBe("unit");
  });

  it("falls back to the declared slow tests gate when no fast one exists", () => {
    expect(
      gateName([
        { id: "lint", command: "bun lint" },
        { id: "test", command: "bun test", tier: "slow" },
      ]),
    ).toBe("test");
  });

  it("falls back to a lone slow JUnit gate when no fast one exists", () => {
    expect(
      gateName([
        { id: "lint", command: "bun lint" },
        {
          id: "unit",
          command: "bun unit",
          tier: "slow",
          format: { junit: "reports/unit.xml" },
        },
      ]),
    ).toBe("unit");
  });

  it("defaults to tests when the repo declares no tests gate", () => {
    expect(
      gateName([
        { id: "lint", command: "bun lint" },
        { id: "typecheck", command: "bunx tsc --noEmit" },
      ]),
    ).toBe("tests");
  });

  it("defaults to tests when several fast gates report JUnit", () => {
    expect(
      gateName([
        {
          id: "unit",
          command: "bun unit",
          format: { junit: "reports/unit.xml" },
        },
        {
          id: "browser",
          command: "bun browser",
          format: { junit: "reports/browser.xml" },
        },
      ]),
    ).toBe("tests");
  });

  it("falls back to the declared slow gate when several fast gates report JUnit", () => {
    expect(
      gateName([
        {
          id: "unit",
          command: "bun unit",
          format: { junit: "reports/unit.xml" },
        },
        {
          id: "browser",
          command: "bun browser",
          format: { junit: "reports/browser.xml" },
        },
        { id: "test", command: "bun test", tier: "slow" },
      ]),
    ).toBe("test");
  });

  it("lets a gate named in the concern win over the fallback", () => {
    expect(
      gateName(
        [
          { id: "tests", command: "bun test" },
          { id: "e2e", command: "bun e2e", tier: "slow" },
        ],
        {
          summary: "browser suite is red",
          evidence: "e2e gate failed on the merge run",
        },
      ),
    ).toBe("e2e");
  });
});
