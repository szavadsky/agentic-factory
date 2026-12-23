import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { OmpHarness } from "../../src/harness/omp/harness.js";
import type { SessionRef } from "../../src/harness/types.js";
import { zeroUsage } from "../../src/harness/usage.js";
import { compactSession } from "../../src/kernel/flow-context.js";
import { sessionCacheHot } from "../../src/kernel/sessions.js";
import { installFakeClock } from "../helpers/fake-clock.js";
import {
  compactRuntime,
  createFakeOmp,
  defaultHome,
  flag,
  silent,
  waitForPrompts,
} from "./omp-resume-helpers.js";

describe("omp resume", () => {
  registerOmpResumePart1();
  registerOmpResumePart2();
  registerOmpResumePart3();
  registerOmpResumePart4();
  registerOmpResumePart5();
  registerOmpResumePart6();
});

async function retriesOnceDeNovoWhenResumedPart1(
  fake: ReturnType<typeof createFakeOmp>,
  sessionDir: string,
  root: string,
  storedDir: string,
  home: string,
) {
  const harness = new OmpHarness({
    retention: "short",
    binary: fake.binary,
    sessionDir,
    readyTimeoutMs: 5_000,
  });
  const session: SessionRef = {
    harness: "omp",
    id: "sess-old",
    cwd: root,
    model: { id: "provider/resume-retry" },
    lastRequestStartedAt: new Date().toISOString(),
    retentionTier: "short",
    compacted: false,
    dir: storedDir,
  };

  const result = await harness.turn({
    model: { id: "provider/resume-retry" },
    session,
    cwd: root,
    prompt: "go",
    denovoPrompt: () => "go de novo",
    timeouts: silent,
  });

  expect(result.stop).toEqual({ kind: "done" });
  expect(result.session?.id).toBe("fresh-session");
  expect(result.session?.dir).toBe(home);

  // The lost resume is recorded, then the de-novo ask starts a fresh session.
  expect(result.attempts).toEqual([
    {
      model: { id: "provider/resume-retry" },
      stop: {
        kind: "infra",
        cause: "crash",
        details: "Session sess-old not found",
      },
      usage: zeroUsage(),
    },
    {
      model: { id: "provider/resume-retry" },
      stop: { kind: "done" },
      usage: result.usage,
    },
  ]);
  expect(fake.prompts()).toEqual(["go de novo"]);
}

async function retriesOnceDeNovoWhenResumedPart2(
  fake: ReturnType<typeof createFakeOmp>,
  storedDir: string,
  home: string,
) {
  const calls = fake.invocations();
  expect(calls).toHaveLength(2);
  expect(flag(calls[0]!, "--resume")).toBe("sess-old");
  expect(flag(calls[0]!, "--session-dir")).toBe(storedDir);
  expect(flag(calls[1]!, "--resume")).toBeUndefined();
  expect(flag(calls[1]!, "--session-dir")).toBe(home);
}

function registerOmpResumePart1(): void {
  it("retries once de novo when the resumed session is not found", async () => {
    const fake = createFakeOmp();
    const root = path.dirname(fake.binary);
    const sessionDir = path.join(root, "sessions");
    const home = defaultHome(sessionDir);
    const storedDir = path.join(root, "stored-home");
    fs.mkdirSync(storedDir, { recursive: true });
    try {
      await retriesOnceDeNovoWhenResumedPart1(
        fake,
        sessionDir,
        root,
        storedDir,
        home,
      );
      await retriesOnceDeNovoWhenResumedPart2(fake, storedDir, home);
    } finally {
      fake.cleanup();
    }
  }, 20_000);
}

function registerOmpResumePart2(): void {
  it("does not retry de novo when the resume failure is not a missing session", async () => {
    const fake = createFakeOmp();
    const root = path.dirname(fake.binary);
    const sessionDir = path.join(root, "sessions");
    const home = defaultHome(sessionDir);
    try {
      const harness = new OmpHarness({
        retention: "short",
        binary: fake.binary,
        sessionDir,
        readyTimeoutMs: 5_000,
        retry: { retries: 5 },
      });
      const session: SessionRef = {
        harness: "omp",
        id: "sess-denied",
        cwd: root,
        model: { id: "provider/resume-denied" },
        lastRequestStartedAt: new Date().toISOString(),
        retentionTier: "short",
        compacted: false,
        dir: home,
      };

      const result = await harness.turn({
        model: { id: "provider/resume-denied" },
        session,
        cwd: root,
        prompt: "go",
        timeouts: silent,
      });

      expect(result.stop).toEqual({
        kind: "infra",
        cause: "crash",
        details: "permission denied opening session sess-denied",
      });
      expect(result.attempts).toHaveLength(1);
      const calls = fake.invocations();
      expect(calls).toHaveLength(1);
      expect(flag(calls[0]!, "--resume")).toBe("sess-denied");
    } finally {
      fake.cleanup();
    }
  }, 20_000);
}

function registerOmpResumePart3(): void {
  it("stores the launch session home and resumes against it", async () => {
    const fake = createFakeOmp();
    const root = path.dirname(fake.binary);
    const sessionDir = path.join(root, "sessions");
    const home = defaultHome(sessionDir);
    try {
      const harness = new OmpHarness({
        retention: "short",
        binary: fake.binary,
        sessionDir,
        readyTimeoutMs: 5_000,
      });
      const first = await harness.turn({
        model: { id: "provider/resume-ok" },
        cwd: root,
        prompt: "go",
        timeouts: silent,
      });

      expect(first.stop).toEqual({ kind: "done" });
      expect(first.session?.id).toBe("live-1");
      expect(first.session?.dir).toBe(home);
      expect(flag(fake.invocations()[0]!, "--session-dir")).toBe(
        first.session?.dir,
      );

      const second = await harness.turn({
        model: { id: "provider/resume-ok" },
        session: first.session,
        cwd: root,
        prompt: "again",
        timeouts: silent,
      });

      expect(second.stop).toEqual({ kind: "done" });
      expect(second.session?.id).toBe("live-1");
      expect(second.session?.dir).toBe(first.session?.dir);

      const resumeCall = fake.invocations()[1]!;
      expect(flag(resumeCall, "--resume")).toBe("live-1");
      expect(flag(resumeCall, "--session-dir")).toBe(first.session?.dir);
    } finally {
      fake.cleanup();
    }
  }, 20_000);
}

function registerOmpResumePart4(): void {
  it("reports a failed de-novo retry as an infra crash instead of looping", async () => {
    const fake = createFakeOmp();
    const root = path.dirname(fake.binary);
    const sessionDir = path.join(root, "sessions");
    const storedDir = path.join(root, "stored-home");
    fs.mkdirSync(storedDir, { recursive: true });
    try {
      const harness = new OmpHarness({
        retention: "short",
        binary: fake.binary,
        sessionDir,
        readyTimeoutMs: 5_000,
        retry: { retries: 5 },
      });
      const session: SessionRef = {
        harness: "omp",
        id: "sess-gone",
        cwd: root,
        model: { id: "provider/resume-dead" },
        lastRequestStartedAt: new Date().toISOString(),
        retentionTier: "short",
        compacted: false,
        dir: storedDir,
      };

      const result = await harness.turn({
        model: { id: "provider/resume-dead" },
        session,
        cwd: root,
        prompt: "go",
        timeouts: silent,
      });

      expect(result.stop).toEqual({
        kind: "infra",
        cause: "crash",
        details: "de novo launch exploded",
      });
      // Both calls are recorded: the lost resume and the failed de-novo start.
      expect(result.attempts?.map((attempt) => attempt.stop)).toEqual([
        {
          kind: "infra",
          cause: "crash",
          details: "Session sess-gone not found",
        },
        {
          kind: "infra",
          cause: "crash",
          details: "de novo launch exploded",
        },
      ]);
      expect(fake.invocations()).toHaveLength(2);
    } finally {
      fake.cleanup();
    }
  }, 20_000);
}

function registerOmpResumePart5(): void {
  it("stamps the configured long retention tier on the returned session", async () => {
    const fake = createFakeOmp();
    const root = path.dirname(fake.binary);
    const sessionDir = path.join(root, "sessions");
    try {
      const harness = new OmpHarness({
        binary: fake.binary,
        sessionDir,
        retention: "long",
        readyTimeoutMs: 5_000,
      });
      const result = await harness.turn({
        model: { id: "provider/resume-ok" },
        cwd: root,
        prompt: "go",
        timeouts: silent,
      });
      expect(result.stop).toEqual({ kind: "done" });
      expect(result.session?.retentionTier).toBe("long");
    } finally {
      fake.cleanup();
    }
  }, 20_000);
}

function registerOmpResumePart6(): void {
  it("keeps a long turn's cache hot through its last model event and skips once idle", async () => {
    const fake = createFakeOmp({ promptDelayMs: 100 });
    const root = path.dirname(fake.binary);
    const sessionDir = path.join(root, "sessions");
    const clock = installFakeClock(Date.parse("2026-11-16T12:00:00.000Z"));
    try {
      const harness = new OmpHarness({
        retention: "short",
        binary: fake.binary,
        sessionDir,
        readyTimeoutMs: 5_000,
      });
      const turnStartedAt = Date.now();
      const pending = harness.turn({
        model: { id: "provider/resume-ok" },
        cwd: root,
        prompt: "long turn",
        timeouts: silent,
      });
      await waitForPrompts(fake, 1);
      clock.advance(10 * 60_000);
      const result = await pending;

      expect(result.stop).toEqual({ kind: "done" });
      expect(
        Date.parse(result.session!.lastRequestStartedAt) - turnStartedAt,
      ).toBe(10 * 60_000);
      expect(sessionCacheHot(result.session!, new Date())).toBe(true);

      const compacted = await compactSession(
        compactRuntime(harness),
        result.session!,
      );
      expect(compacted?.session.compacted).toBe(true);
      const launches = () =>
        fake.invocations().filter((args) => args.includes("--mode"));
      expect(launches()).toHaveLength(2);
      expect(flag(launches()[1]!, "--resume")).toBe(result.session!.id);

      clock.advance(10 * 60_000);
      expect(sessionCacheHot(result.session!, new Date())).toBe(false);
      expect(
        await compactSession(compactRuntime(harness), result.session!),
      ).toBeUndefined();
      expect(launches()).toHaveLength(2);
    } finally {
      clock.restore();
      fake.cleanup();
    }
  }, 20_000);
}
