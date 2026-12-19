import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  ConfigError,
  loadConfigs,
  repoConfigSchema,
} from "../../src/kernel/config.js";
import {
  GATE_TIMEOUT_SEC,
  gateTimeoutSec,
  runDeclaredGate,
} from "../../src/kernel/gates.js";
import {
  GATE_DEADLINE_ENV,
  gateDeadlineEnv,
} from "../../src/kernel/gates-deadline.js";
import type { GateConfig } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";

function declaredGate(patch: Partial<GateConfig> = {}): GateConfig {
  return { id: "gate", command: "true", ...patch };
}

describe("Windows gate wall override", () => {
  it("applies windowsTimeoutSec only on Windows and keeps timeoutSec elsewhere", () => {
    const gate = declaredGate({
      id: "tests",
      timeoutSec: 900,
      windowsTimeoutSec: 1800,
    });
    expect(gateTimeoutSec(gate, "windows")).toBe(1800);
    expect(gateTimeoutSec(gate, "linux")).toBe(900);
    expect(gateTimeoutSec(gate, "darwin")).toBe(900);
    expect(gateTimeoutSec(declaredGate({ timeoutSec: 1800 }), "windows")).toBe(
      1800,
    );
    expect(
      gateTimeoutSec(declaredGate({ windowsTimeoutSec: 1800 }), "windows"),
    ).toBe(1800);
    expect(
      gateTimeoutSec(declaredGate({ windowsTimeoutSec: 1800 }), "linux"),
    ).toBe(GATE_TIMEOUT_SEC);
  });

  it("falls back to timeoutSec when a runtime windows override is not positive finite", () => {
    for (const windowsTimeoutSec of [
      0,
      -5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(
        gateTimeoutSec(
          declaredGate({ timeoutSec: 1200, windowsTimeoutSec }),
          "windows",
        ),
      ).toBe(1200);
    }
  });

  it("parses a gate's Windows override and rejects invalid values at config load", () => {
    const repo = repoConfigSchema.parse({
      gates: [
        {
          id: "tests",
          command: "bun test",
          timeoutSec: 900,
          windowsTimeoutSec: 1800,
        },
        { id: "lint", command: "biome check" },
      ],
    });
    expect(repo.gates.map((gate) => gate.windowsTimeoutSec)).toEqual([
      1800,
      undefined,
    ]);
    for (const windowsTimeoutSec of [
      0,
      -5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "1800",
      null,
    ]) {
      expect(
        repoConfigSchema.safeParse({
          gates: [{ id: "tests", command: "bun test", windowsTimeoutSec }],
        }).success,
      ).toBe(false);
    }
    const root = makeTmp("gate-windows-wall-");
    try {
      fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
      fs.writeFileSync(
        path.join(root, ".factory/repo.yaml"),
        "gates:\n  - id: tests\n    command: bun test\n    windowsTimeoutSec: 0\n",
      );
      expect(() => loadConfigs(root)).toThrow(ConfigError);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs and diagnoses a gate under the effective Windows wall only on Windows", async () => {
    const root = makeTmp("gate-windows-timeout-");
    try {
      const gate = declaredGate({
        id: "slow",
        command: "sleep 1",
        timeoutSec: 60,
        windowsTimeoutSec: 0.2,
      });
      const windows = await runDeclaredGate(
        root,
        gate,
        undefined,
        undefined,
        undefined,
        { platform: "windows", shellScratchProblems: () => [] },
      );
      expect(windows.res.timedOut).toBe(true);
      expect(windows.check.summary).toBe("timed out after 0.2s");
      expect(windows.check.details).toMatchObject({
        kind: "infra",
        cause: "timed out after 0.2s",
      });
      for (const platform of ["linux", "darwin"] as const) {
        const original = await runDeclaredGate(
          root,
          gate,
          undefined,
          undefined,
          undefined,
          { platform, shellScratchProblems: () => [] },
        );
        expect(original.res.timedOut).toBe(false);
        expect(original.check.ok).toBe(true);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("exports a gate deadline only for a valid Windows override", () => {
    const now = 1_700_000_000_000;
    expect(
      gateDeadlineEnv(
        declaredGate({ windowsTimeoutSec: 1800 }),
        "windows",
        now,
      ),
    ).toEqual({ [GATE_DEADLINE_ENV]: String(now + 1_800_000) });
    expect(
      gateDeadlineEnv(declaredGate({ windowsTimeoutSec: 0.2 }), "windows", now),
    ).toEqual({ [GATE_DEADLINE_ENV]: String(now + 200) });
    for (const platform of ["linux", "darwin"] as const) {
      expect(
        gateDeadlineEnv(
          declaredGate({ windowsTimeoutSec: 1800 }),
          platform,
          now,
        ),
      ).toStrictEqual({ [GATE_DEADLINE_ENV]: undefined });
    }
    expect(
      gateDeadlineEnv(declaredGate({ timeoutSec: 1800 }), "windows", now),
    ).toStrictEqual({ [GATE_DEADLINE_ENV]: undefined });
    expect(gateDeadlineEnv(declaredGate(), "windows", now)).toStrictEqual({
      [GATE_DEADLINE_ENV]: undefined,
    });
    for (const windowsTimeoutSec of [
      0,
      -5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(
        gateDeadlineEnv(declaredGate({ windowsTimeoutSec }), "windows", now),
      ).toStrictEqual({ [GATE_DEADLINE_ENV]: undefined });
    }
  });

  it("passes the Windows gate deadline to the gate command and nothing elsewhere", async () => {
    const root = makeTmp("gate-windows-deadline-");
    const priorDeadlineEnv = process.env[GATE_DEADLINE_ENV];
    process.env[GATE_DEADLINE_ENV] = "12345";
    try {
      const command = `printf 'deadline=%s' "\${FACTORY_GATE_DEADLINE_AT_MS:-unset}"`;
      const fakeOs = (platform: "windows" | "linux") => ({
        platform,
        shellScratchProblems: () => [],
      });
      const gate = declaredGate({
        id: "deadline",
        command,
        timeoutSec: 60,
        windowsTimeoutSec: 1800,
      });
      const before = Date.now();
      const windows = await runDeclaredGate(
        root,
        gate,
        undefined,
        undefined,
        undefined,
        fakeOs("windows"),
      );
      const after = Date.now();
      expect(windows.res.code).toBe(0);
      const match = /^deadline=(\d+)$/.exec(windows.res.stdout.trim());
      expect(match).not.toBeNull();
      const deadline = Number(match?.[1]);
      expect(deadline).toBeGreaterThanOrEqual(before + 1_800_000);
      expect(deadline).toBeLessThanOrEqual(after + 1_800_000);
      const linux = await runDeclaredGate(
        root,
        gate,
        undefined,
        undefined,
        undefined,
        fakeOs("linux"),
      );
      expect(linux.res.stdout.trim()).toBe("deadline=unset");
      const noOverride = await runDeclaredGate(
        root,
        declaredGate({ id: "deadline", command, timeoutSec: 60 }),
        undefined,
        undefined,
        undefined,
        fakeOs("windows"),
      );
      expect(noOverride.res.stdout.trim()).toBe("deadline=unset");
    } finally {
      if (priorDeadlineEnv === undefined) {
        delete process.env[GATE_DEADLINE_ENV];
      } else {
        process.env[GATE_DEADLINE_ENV] = priorDeadlineEnv;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
