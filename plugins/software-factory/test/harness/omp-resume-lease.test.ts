import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { OmpHarness } from "../../src/harness/omp/harness.js";
import type { SessionRef } from "../../src/harness/types.js";
import { zeroUsage } from "../../src/harness/usage.js";
import {
  createFakeOmp,
  flag,
  silent,
  stopDetailText,
} from "./omp-resume-helpers.js";

describe("omp resume lease", () => {
  registerOmpResumePart7();
  registerOmpResumePart8();
  registerOmpResumePart9();
});

function registerOmpResumePart7(): void {
  it("relaunches once resuming the same session when the lease claim times out", async () => {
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
      });
      const session: SessionRef = {
        harness: "omp",
        id: "sess-lease",
        cwd: root,
        model: { id: "provider/lease-retry" },
        lastRequestStartedAt: new Date().toISOString(),
        retentionTier: "short",
        compacted: false,
        dir: storedDir,
      };

      const result = await harness.turn({
        model: { id: "provider/lease-retry" },
        session,
        cwd: root,
        prompt: "go",
        timeouts: silent,
      });

      expect(result.stop).toEqual({ kind: "done" });
      expect(result.session?.id).toBe("sess-lease");
      expect(result.session?.dir).toBe(storedDir);

      expect(result.attempts).toHaveLength(2);
      const firstStop = result.attempts?.[0]?.stop;
      expect(firstStop).toMatchObject({ kind: "infra", cause: "crash" });
      const firstDetails = stopDetailText(firstStop);
      expect(firstDetails.startsWith("Session lease claim timed out")).toBe(
        true,
      );
      expect(firstDetails).toContain("cli.js:26909");
      expect(firstDetails.length).toBeLessThanOrEqual(501);
      expect(result.attempts?.[0]?.usage).toEqual(zeroUsage());
      expect(result.attempts?.[1]?.stop).toEqual({ kind: "done" });

      const calls = fake.invocations();
      expect(calls).toHaveLength(2);
      expect(flag(calls[0] ?? [], "--resume")).toBe("sess-lease");
      expect(flag(calls[0] ?? [], "--session-dir")).toBe(storedDir);
      expect(flag(calls[1] ?? [], "--resume")).toBe("sess-lease");
      expect(flag(calls[1] ?? [], "--session-dir")).toBe(storedDir);
      expect(fake.prompts()).toEqual(["go"]);
    } finally {
      fake.cleanup();
    }
  }, 20_000);
}

function registerOmpResumePart8(): void {
  it("surfaces a second consecutive lease timeout as an infra crash with the message in details", async () => {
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
        id: "sess-lease-dead",
        cwd: root,
        model: { id: "provider/lease-dead" },
        lastRequestStartedAt: new Date().toISOString(),
        retentionTier: "short",
        compacted: false,
        dir: storedDir,
      };

      const result = await harness.turn({
        model: { id: "provider/lease-dead" },
        session,
        cwd: root,
        prompt: "go",
        timeouts: silent,
      });

      expect(result.stop).toMatchObject({ kind: "infra", cause: "crash" });
      const stopDetails = stopDetailText(result.stop);
      expect(stopDetails.startsWith("Session lease claim timed out")).toBe(
        true,
      );
      expect(stopDetails).toContain("cli.js:26909");
      expect(stopDetails.length).toBeLessThanOrEqual(501);

      expect(result.attempts).toHaveLength(2);
      for (const attempt of result.attempts ?? []) {
        expect(attempt.stop).toMatchObject({ kind: "infra", cause: "crash" });
        const details = stopDetailText(attempt.stop);
        expect(details.startsWith("Session lease claim timed out")).toBe(true);
        expect(details).toContain("cli.js:26909");
        expect(details.length).toBeLessThanOrEqual(501);
      }

      const calls = fake.invocations();
      expect(calls).toHaveLength(2);
      expect(flag(calls[0] ?? [], "--resume")).toBe("sess-lease-dead");
      expect(flag(calls[0] ?? [], "--session-dir")).toBe(storedDir);
      expect(flag(calls[1] ?? [], "--resume")).toBe("sess-lease-dead");
      expect(flag(calls[1] ?? [], "--session-dir")).toBe(storedDir);
      expect(fs.existsSync(path.join(root, "prompts.ndjson"))).toBe(false);
    } finally {
      fake.cleanup();
    }
  }, 20_000);
}

function registerOmpResumePart9(): void {
  it("does not retry a fresh launch whose pre-ready crash is not a lease timeout", async () => {
    const fake = createFakeOmp();
    const root = path.dirname(fake.binary);
    const sessionDir = path.join(root, "sessions");
    try {
      const harness = new OmpHarness({
        retention: "short",
        binary: fake.binary,
        sessionDir,
        readyTimeoutMs: 5_000,
      });

      const result = await harness.turn({
        model: { id: "provider/crash-dead" },
        cwd: root,
        prompt: "go",
        timeouts: silent,
      });

      expect(result.stop).toEqual({
        kind: "infra",
        cause: "crash",
        details: "de novo launch exploded",
      });
      expect(result.attempts).toHaveLength(1);
      expect(fake.invocations()).toHaveLength(1);
      expect(fs.existsSync(path.join(root, "prompts.ndjson"))).toBe(false);
    } finally {
      fake.cleanup();
    }
  }, 20_000);
}
