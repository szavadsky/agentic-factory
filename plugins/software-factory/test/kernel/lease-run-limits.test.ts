import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { acquireLease, repoLeaseScope } from "../../src/core/lease-store.js";
import { ConfigError, loadLeaseConfigs } from "../../src/kernel/config.js";
import { gateLeaseRequest } from "../../src/kernel/gate-lease-request.js";
import { GateLeaseWaitError } from "../../src/kernel/gate-lease-wait-error.js";
import { runDeclaredGate } from "../../src/kernel/gates.js";
import { configuredSemaphoreLease } from "../../src/kernel/semaphore-leases.js";
import type { ConfigBundle, GateConfig } from "../../src/kernel/types.js";
import { resolveGateLeaseRequest } from "../../scripts/gate-lease-config.js";
import {
  cleanupLeaseTest,
  collect,
  makeTempDir,
  runFactory,
} from "../helpers/lease-cli.js";
import { withLeaseDb } from "../helpers/lease-process.js";

const tempDirs: string[] = [];
const spawned: ReturnType<typeof Bun.spawn>[] = [];

afterEach(async () => {
  await cleanupLeaseTest(spawned, tempDirs);
});

function writeRepo(
  repoDir: string,
  options: { waitSec?: number; brokenSemaphores?: boolean } = {},
): void {
  fs.mkdirSync(path.join(repoDir, ".factory"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, ".factory", "repo.yaml"),
    [
      "baseBranch: main",
      "semaphores:",
      "  - name: gate-sem",
      options.brokenSemaphores ? "    max: 0" : "    max: 1",
      "gates:",
      "  - id: probe",
      "    command: 'true'",
      "    semaphores: [gate-sem]",
      ...(options.waitSec !== undefined
        ? [`    waitSec: ${options.waitSec}`]
        : []),
      "",
    ].join("\n"),
    "utf8",
  );
}

function makeGateConfigs(
  gate: GateConfig,
  semaphores: { name: string; max: number }[],
): ConfigBundle {
  return {
    repo: {
      baseBranch: "main",
      artifactRoot: ".factory/artifacts",
      setup: [],
      gates: [gate],
      semaphores,
      requireGates: false,
      gateBaseline: false,
    },
    process: {
      taskTypes: {},
      flows: {},
      boundary: {},
      semaphores: [],
    },
    run: {
      aliases: {},
      harnesses: {},
      limits: { maxParallel: 1 },
      semaphores: [],
    },
  } as unknown as ConfigBundle;
}

describe("lease run limits and config reading", () => {
  it("waits by the gate's waitSec and lets --wait-ms override it", async () => {
    const dir = makeTempDir(tempDirs);
    const dbPath = path.join(dir, "leases.sqlite");
    const repoDir = path.join(dir, "repo");
    writeRepo(repoDir, { waitSec: 0.25 });
    const holder = await acquireLease(
      {
        semaphores: [
          {
            name: "gate-sem",
            max: 1,
            declaredIn: "repo.yaml",
            scope: repoLeaseScope(repoDir),
          },
        ],
        priority: 0,
        waitLimitMs: 5_000,
      },
      { dbPath, pollMs: 10 },
    );
    const run = (extra: string[]) =>
      collect(
        runFactory(
          [
            "lease",
            "run",
            "--repo",
            repoDir,
            "--gate",
            "probe",
            ...extra,
            "--",
            process.execPath,
            "-e",
            "process.exit(0)",
          ],
          dbPath,
          spawned,
        ),
      );
    try {
      const timedOut = await run([]);
      expect(timedOut.code).toBe(75);
      expect(timedOut.stderr).toContain("timed out after 250ms");

      const overridden = await run(["--wait-ms", "120"]);
      expect(overridden.code).toBe(75);
      expect(overridden.stderr).toContain("timed out after 120ms");
    } finally {
      await holder.release();
    }
  });

  it("reads only gates and semaphores, so broken process and run configs do not stop a slot", async () => {
    const dir = makeTempDir(tempDirs);
    const dbPath = path.join(dir, "leases.sqlite");
    const repoDir = path.join(dir, "repo");
    writeRepo(repoDir);
    fs.writeFileSync(
      path.join(repoDir, ".factory", "process.yaml"),
      [
        "flows: not-a-map",
        "semaphores:",
        "  - name: process-sem",
        "    max: 1",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, ".factory", "run.yaml"),
      [
        "limits: { iterations: many }",
        "semaphores:",
        "  - name: run-sem",
        "    max: 1",
        "",
      ].join("\n"),
      "utf8",
    );
    const run = (args: string[]) =>
      collect(
        runFactory(
          [...args, "--", process.execPath, "-e", "process.exit(0)"],
          dbPath,
          spawned,
        ),
      );
    expect(
      (await run(["lease", "run", "--repo", repoDir, "--gate", "probe"])).code,
    ).toBe(0);
    expect(
      (
        await run([
          "lease",
          "run",
          "--repo",
          repoDir,
          "--semaphore",
          "process-sem",
        ])
      ).code,
    ).toBe(0);
    expect(
      (await run(["lease", "run", "--repo", repoDir, "--semaphore", "run-sem"]))
        .code,
    ).toBe(0);

    fs.writeFileSync(
      path.join(repoDir, ".factory", "process.yaml"),
      "flows: [unclosed\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, ".factory", "run.yaml"),
      "limits: { iterations: many\n",
      "utf8",
    );
    expect(
      (await run(["lease", "run", "--repo", repoDir, "--gate", "probe"])).code,
    ).toBe(0);
  });

  it("reports broken semaphore declarations instead of defaulting", async () => {
    const dir = makeTempDir(tempDirs);
    const dbPath = path.join(dir, "leases.sqlite");
    const repoDir = path.join(dir, "repo");
    writeRepo(repoDir, { brokenSemaphores: true });
    const result = await collect(
      runFactory(
        [
          "lease",
          "run",
          "--repo",
          repoDir,
          "--gate",
          "probe",
          "--",
          process.execPath,
          "-e",
          "process.exit(0)",
        ],
        dbPath,
        spawned,
      ),
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("semaphores.0.max");

    const otherRepo = path.join(dir, "other");
    writeRepo(otherRepo);
    fs.writeFileSync(
      path.join(otherRepo, ".factory", "process.yaml"),
      "semaphores:\n  - name: gate-sem\n    max: nope\n",
      "utf8",
    );
    const processBroken = await collect(
      runFactory(
        [
          "lease",
          "run",
          "--repo",
          otherRepo,
          "--gate",
          "probe",
          "--",
          process.execPath,
          "-e",
          "process.exit(0)",
        ],
        dbPath,
        spawned,
      ),
    );
    expect(processBroken.code).toBe(1);
    expect(processBroken.stderr).toContain("semaphores.0.max");
  });

  it("resolves gate lease requests from partial config layers", () => {
    const dir = makeTempDir(tempDirs);
    const repoDir = path.join(dir, "repo");
    writeRepo(repoDir, { waitSec: 2 });
    fs.writeFileSync(
      path.join(repoDir, ".factory", "process.yaml"),
      "flows: not-a-map\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, ".factory", "run.yaml"),
      "limits: { iterations: many }\n",
      "utf8",
    );
    const request = resolveGateLeaseRequest({
      gateId: "probe",
      repoRoot: repoDir,
    });
    expect(request?.semaphores.map((sem) => sem.name)).toEqual(["gate-sem"]);
    expect(request?.waitMs).toBe(2000);
    expect(request?.minimum).toBeUndefined();

    const broken = path.join(dir, "broken");
    writeRepo(broken, { brokenSemaphores: true });
    expect(() => loadLeaseConfigs(broken)).toThrow(ConfigError);
  });

  it("names holders by repo scope and excludes another repo's same-named semaphore", async () => {
    const rootA = makeTempDir(tempDirs, "gate-holder-a-");
    const rootB = makeTempDir(tempDirs, "gate-holder-b-");
    const dbPath = path.join(rootA, "leases.sqlite");
    const scopeA = repoLeaseScope(rootA);
    const scopeB = repoLeaseScope(rootB);
    const gate: GateConfig = {
      id: "probe",
      command: "true",
      semaphores: ["gate"],
      waitSec: 0.1,
    };
    const configsA = makeGateConfigs(gate, [{ name: "gate", max: 1 }]);
    await withLeaseDb(dbPath, async () => {
      const holdA = await acquireLease(
        {
          semaphores: [
            { name: "gate", max: 1, declaredIn: "repo.yaml", scope: scopeA },
          ],
          priority: 0,
          waitLimitMs: 1_000,
        },
        { dbPath, pollMs: 10 },
      );
      const holdB = await acquireLease(
        {
          semaphores: [
            { name: "gate", max: 1, declaredIn: "repo.yaml", scope: scopeB },
          ],
          priority: 0,
          waitLimitMs: 1_000,
        },
        { dbPath, pollMs: 10 },
      );
      try {
        const request = gateLeaseRequest(configsA, rootA, "probe");
        let caught: unknown;
        try {
          await runDeclaredGate(
            rootA,
            gate,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            request,
          );
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(GateLeaseWaitError);
        const message = (caught as Error).message;
        expect(message).toContain(`${scopeA}:gate: 1/1`);
        expect(message).not.toContain("gate: 2/1");
        expect(message).not.toContain(scopeB);
      } finally {
        await holdA.release();
        await holdB.release();
      }
    });
  });
});

describe("lease run config slices", () => {
  it("carries run alias subscriptions and script semaphore through extends", () => {
    const dir = makeTempDir(tempDirs);
    const repoDir = path.join(dir, "repo");
    fs.mkdirSync(path.join(repoDir, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".factory", "repo.yaml"),
      [
        "baseBranch: main",
        "semaphores:",
        "  - name: gate-sem",
        "    max: 1",
        "  - name: custom-script",
        "    max: 2",
        "gates:",
        "  - id: probe",
        "    command: 'true'",
        "    semaphores: [gate-sem, pool, fallback-pool, extra-pool, retired-pool]",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, ".factory", "run-base.yaml"),
      [
        "aliases:",
        "  worker:",
        "    harness: fake",
        "    model: primary",
        "    subscription: pool",
        "    fallbacks:",
        "      - harness: fake",
        "        model: fallback",
        "        subscription: fallback-pool",
        "  retired:",
        "    harness: fake",
        "    model: old",
        "    subscription: retired-pool",
        "  broken:",
        "    harness: fake",
        "limits:",
        "  scriptSemaphore: base-script",
        "  iterations: many",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, ".factory", "run.yaml"),
      [
        "extends: run-base.yaml",
        "aliases:",
        "  worker:",
        "    model: override",
        "  retired: null",
        "  fresh:",
        "    harness: fake",
        "    model: new",
        "    subscription: extra-pool",
        "  broken:",
        "    harness: 7",
        "limits:",
        "  scriptSemaphore: custom-script",
        "",
      ].join("\n"),
      "utf8",
    );

    const configs = loadLeaseConfigs(repoDir);
    expect(configs.run?.aliases?.worker?.subscription).toBe("pool");
    expect(configs.run?.aliases?.worker?.fallbacks).toEqual([
      { model: "fallback", subscription: "fallback-pool" },
    ]);
    expect(configs.run?.aliases?.fresh?.subscription).toBe("extra-pool");
    expect(configs.run?.aliases?.retired).toBeUndefined();
    expect(configs.run?.limits?.scriptSemaphore).toBe("custom-script");

    const gateLease = gateLeaseRequest(configs, repoDir, "probe");
    const semaphores = new Map(
      (gateLease?.semaphores ?? []).map((semaphore) => [
        semaphore.name,
        semaphore,
      ]),
    );
    expect(semaphores.get("pool")).toMatchObject({
      max: 1,
      scope: "machine",
    });
    expect(semaphores.get("fallback-pool")).toMatchObject({
      max: 1,
      scope: "machine",
    });
    expect(semaphores.get("extra-pool")).toMatchObject({
      max: 1,
      scope: "machine",
    });
    expect(semaphores.get("gate-sem")).toMatchObject({
      max: 1,
      scope: repoLeaseScope(repoDir),
    });
    expect(semaphores.has("retired-pool")).toBe(false);
    expect(
      configuredSemaphoreLease("script", configs, repoDir),
    ).toBeUndefined();
    expect(
      configuredSemaphoreLease("custom-script", configs, repoDir)?.max,
    ).toBe(2);

    fs.writeFileSync(
      path.join(repoDir, ".factory", "run.yaml"),
      ["extends: run-base.yaml", "limits:", "  scriptSemaphore: null", ""].join(
        "\n",
      ),
      "utf8",
    );
    const restarted = loadLeaseConfigs(repoDir);
    expect(restarted.run?.limits?.scriptSemaphore).toBeUndefined();
    expect(configuredSemaphoreLease("script", restarted, repoDir)?.max).toBe(8);
    expect(
      configuredSemaphoreLease("custom-script", restarted, repoDir)?.max,
    ).toBe(2);

    fs.writeFileSync(
      path.join(repoDir, ".factory", "run.yaml"),
      ["extends: run-base.yaml", "limits:", "  scriptSemaphore: 7", ""].join(
        "\n",
      ),
      "utf8",
    );
    const invalid = loadLeaseConfigs(repoDir);
    expect(invalid.run?.limits?.scriptSemaphore).toBeUndefined();
    expect(configuredSemaphoreLease("script", invalid, repoDir)?.max).toBe(8);
  });
});
