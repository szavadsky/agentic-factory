import { describe, expect, it } from "bun:test";
import {
  isRelaunchStep,
  relaunchesDeNovo,
  relaunchRemedy,
} from "../../src/kernel/flow-context.js";
import type { StepRecord } from "../../src/kernel/types.js";

function record(patch: Partial<StepRecord>): StepRecord {
  return {
    seq: 1,
    iteration: 1,
    slug: "beta",
    step: "implement",
    round: 1,
    actor: "agent",
    startedAt: "2026-01-01T00:00:00.000Z",
    ...patch,
  };
}

function crashRecord(patch: Partial<StepRecord> = {}): StepRecord {
  return record({
    stop: { kind: "infra", cause: "crash" },
    ok: false,
    ...patch,
  });
}

describe("isRelaunchStep", () => {
  it("relaunches a turn recovery sealed for the current revision", () => {
    expect(isRelaunchStep([crashRecord()], "beta", "implement", 0)).toBe(true);
  });

  it("relaunches a crash the turn itself reported too", () => {
    const reported = crashRecord({
      cause: { kind: "error", detail: "harness died" },
      usage: {
        in: 1,
        cacheRead: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        out: 1,
        reasoningOut: 0,
      },
    });
    expect(isRelaunchStep([reported], "beta", "implement", 0)).toBe(true);
  });

  it("ignores a crash-sealed script step", () => {
    expect(
      isRelaunchStep(
        [crashRecord({ actor: "script" })],
        "beta",
        "implement",
        0,
      ),
    ).toBe(false);
  });

  it("ignores a crash of a revision the task has amended past", () => {
    expect(isRelaunchStep([crashRecord()], "beta", "implement", 1)).toBe(false);
  });

  it("ignores an older crash once a later turn completed the step", () => {
    const completed = record({ seq: 2, endedAt: "2026-01-01T00:01:00.000Z" });
    expect(
      isRelaunchStep([crashRecord(), completed], "beta", "implement", 0),
    ).toBe(false);
  });
});

describe("relaunchRemedy", () => {
  const spooled = crashRecord({
    stop: { kind: "infra", cause: "crash", remedy: "redirect-output" },
  });

  it("names the remedy of the crash the relaunch resumes", () => {
    expect(relaunchRemedy([spooled], "beta", "implement", 0)).toBe(
      "redirect-output",
    );
  });

  it("names none for a bare crash, an amended revision or a completed step", () => {
    expect(relaunchRemedy([crashRecord()], "beta", "implement", 0)).toBe(
      undefined,
    );
    expect(relaunchRemedy([spooled], "beta", "implement", 1)).toBe(undefined);
    const completed = record({ seq: 2, endedAt: "2026-01-01T00:01:00.000Z" });
    expect(relaunchRemedy([spooled, completed], "beta", "implement", 0)).toBe(
      undefined,
    );
  });
});

describe("relaunchesDeNovo", () => {
  it("starts de novo after a harness-reported crash", () => {
    expect(relaunchesDeNovo([crashRecord()], "beta", "implement", 0)).toBe(
      true,
    );
  });

  it("resumes the intact session after a crash startup recovery sealed", () => {
    const sealed = crashRecord({
      orphan: {
        reason: "record left unended by a dead launch",
        closedBy: "recovery",
        checkedAt: "2026-01-01T00:00:00.000Z",
      },
    });
    expect(relaunchesDeNovo([sealed], "beta", "implement", 0)).toBe(false);
    expect(isRelaunchStep([sealed], "beta", "implement", 0)).toBe(true);
  });

  it("is not a relaunch once a later turn completed the step", () => {
    const completed = record({ seq: 2, endedAt: "2026-01-01T00:01:00.000Z" });
    expect(
      relaunchesDeNovo([crashRecord(), completed], "beta", "implement", 0),
    ).toBe(false);
  });
});
