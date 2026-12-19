import { describe, expect, it } from "bun:test";
import type { ProcessResult } from "../../src/core/proc.js";
import { runnerInfrastructureError } from "../../src/kernel/dev-cicd-infra.js";
import type { ConfirmationDeadline } from "../../src/kernel/dev-cicd-types.js";

function result(overrides: Partial<ProcessResult>): ProcessResult {
  return {
    code: 1,
    stdout: "",
    stderr: "",
    timedOut: false,
    aborted: false,
    durationMs: 100,
    ...overrides,
  };
}

function deadline(expired: boolean): ConfirmationDeadline {
  const startedAtMs = Date.now();
  return {
    startedAtMs,
    timeoutSec: 10,
    boundMs: 3_000,
    expiresAtMs: expired ? startedAtMs - 1 : startedAtMs + 10_000,
  };
}

describe("runnerInfrastructureError", () => {
  it("classifies an unverified termination past the slow bound as infrastructure, not a slow verdict", () => {
    const error = runnerInfrastructureError(
      "too-slow",
      "pkg/test/a.test.ts",
      result({
        code: null,
        timedOut: true,
        durationMs: 3_500,
        cleanupUnresolved:
          "termination after timeout unverified for pid 42: child had not exited when the run returned",
        stderr: "actual test red: pkg/test/a.test.ts > boom",
      }),
      deadline(false),
    );

    expect(error).toBeDefined();
    expect(error?.couldNotStart).toBe(true);
    expect(error?.error).toContain("could not run");
    expect(error?.error).toContain(
      "termination after timeout unverified for pid 42",
    );
    expect(error?.error).not.toContain("exceeded suite bound");
  });

  it("classifies a launch failure as infrastructure without duplicating the spawn message as red", () => {
    const error = runnerInfrastructureError(
      "failing",
      "pkg/test/a.test.ts",
      result({
        spawnFailed: "spawn bun ENOENT",
        stderr: "spawn bun ENOENT",
      }),
      deadline(false),
    );

    expect(error?.couldNotStart).toBe(true);
    expect(error?.error).toContain("could not start: spawn bun ENOENT");
    expect(error?.error).not.toContain("also red");
  });

  it("keeps a settled actual red apart from the infra cause", () => {
    const error = runnerInfrastructureError(
      "too-slow",
      "pkg/test/a.test.ts",
      result({
        code: 126,
        durationMs: 3_150,
        stderr:
          "actual test red: pkg/test/a.test.ts > boom\ntests gate: sweep settlement unresolved: seam cleanup unresolved for seam s",
      }),
      deadline(false),
    );

    expect(error?.couldNotStart).toBe(true);
    expect(error?.error).toContain(
      "sweep settlement unresolved: seam cleanup unresolved for seam s",
    );
    expect(error?.error).toContain(
      "also red: actual test red: pkg/test/a.test.ts > boom",
    );
  });

  it("rides beside the deadline expiry when the wall also crossed", () => {
    const error = runnerInfrastructureError(
      "failing",
      "pkg/test/a.test.ts",
      result({
        code: 126,
        stderr: "tests gate: test slot wait exceeded: holder pid 42",
      }),
      deadline(true),
    );

    expect(error?.couldNotStart).toBe(true);
    expect(error?.error).toContain("test slot wait exceeded: holder pid 42");
    expect(error?.error).toContain("confirmation deadline expired");
  });

  it("leaves a settled red run for the kind policy to judge", () => {
    const error = runnerInfrastructureError(
      "failing",
      "pkg/test/a.test.ts",
      result({ stderr: "actual test red: pkg/test/a.test.ts > boom" }),
      deadline(false),
    );

    expect(error).toBeUndefined();
  });
});
