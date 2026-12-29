import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { acquireLease, repoLeaseScope } from "../../src/core/lease-store.js";
import {
  TESTS_GATE_REFUSAL_KIND,
  TESTS_GATE_REFUSAL_PATH_ENV,
  TESTS_GATE_WAIT_ENV,
} from "../../scripts/gate-lease-env.js";
import { gateRefusalHolders } from "../../scripts/run-tests-cached-core.js";
import { cached, miniPackage } from "../helpers/run-tests-cached-fixture.js";
import { makeTmp } from "../helpers/tmp.js";

const RUNNER = path.resolve(import.meta.dir, "../../scripts/run-tests.ts");
const REFUSAL_REL = ".cache/suite/fast.gate-refusal.json";

/** A well-formed refusal record naming a dead holder pid. */
const FORGED_RECORD = `${JSON.stringify({
  kind: TESTS_GATE_REFUSAL_KIND,
  timeoutMs: 1000,
  holders: ["tests-gate held by pid 999999 (lease 1)"],
})}\n`;

function writeGateRepo(dir: string, max: number): { configPath: string } {
  fs.mkdirSync(path.join(dir, ".factory"), { recursive: true });
  const configPath = path.join(dir, ".factory", "repo.yaml");
  fs.writeFileSync(
    configPath,
    [
      "baseBranch: main",
      "gates:",
      "  - id: tests",
      "    command: bun test",
      "    semaphores: [tests-gate]",
      "semaphores:",
      "  - name: tests-gate",
      `    max: ${max}`,
      "",
    ].join("\n"),
  );
  return { configPath };
}

async function occupyGate(
  dir: string,
  dbPath: string,
  configPath: string,
): Promise<() => Promise<void>> {
  const lease = await acquireLease(
    {
      semaphores: [
        {
          name: "tests-gate",
          max: 1,
          declaredIn: configPath,
          scope: repoLeaseScope(dir),
        },
      ],
      priority: 0,
      waitLimitMs: 5_000,
    },
    { dbPath },
  );
  return () => lease.release();
}

async function withForcedGateWait<T>(body: () => T): Promise<T> {
  const previous = process.env[TESTS_GATE_WAIT_ENV];
  process.env[TESTS_GATE_WAIT_ENV] = "1";
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env[TESTS_GATE_WAIT_ENV];
    else process.env[TESTS_GATE_WAIT_ENV] = previous;
  }
}

describe("tests-gate refusal record", () => {
  it("parses only a well-formed refusal record", () => {
    expect(gateRefusalHolders(FORGED_RECORD)).toEqual([
      "tests-gate held by pid 999999 (lease 1)",
    ]);
    expect(
      gateRefusalHolders(
        JSON.stringify({ kind: TESTS_GATE_REFUSAL_KIND, holders: [] }),
      ),
    ).toEqual([]);
    expect(gateRefusalHolders("not json")).toBeUndefined();
    expect(gateRefusalHolders("[]")).toBeUndefined();
    expect(gateRefusalHolders("null")).toBeUndefined();
    expect(
      gateRefusalHolders(JSON.stringify({ kind: "other", holders: [] })),
    ).toBeUndefined();
    expect(
      gateRefusalHolders(JSON.stringify({ kind: TESTS_GATE_REFUSAL_KIND })),
    ).toBeUndefined();
    expect(
      gateRefusalHolders(
        JSON.stringify({ kind: TESTS_GATE_REFUSAL_KIND, holders: [42] }),
      ),
    ).toBeUndefined();
  });

  it("records a fresh refusal and exits 126 when the tests-gate wait times out", async () => {
    const dir = makeTmp("run-tests-gate-refusal-");
    const { configPath } = writeGateRepo(dir, 1);
    const dbPath = path.join(dir, "leases.sqlite");
    const record = path.join(dir, "refusal.json");
    fs.writeFileSync(
      path.join(dir, "green.test.ts"),
      'import { it } from "bun:test";\nit("green", () => {});\n',
    );
    // A leftover record must not pass for this run's refusal.
    fs.writeFileSync(record, "stale\n");
    const release = await occupyGate(dir, dbPath, configPath);
    try {
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const name of [
        "FACTORY_JUNIT_PATH",
        "FACTORY_FLAKE_PATH",
        TESTS_GATE_REFUSAL_PATH_ENV,
        TESTS_GATE_WAIT_ENV,
        "FACTORY_RUN_WAITS_PATH",
        "FACTORY_RUN_BUDGET",
        "FACTORY_LEASE_TOKEN",
        "FACTORY_LEASE_FILE",
      ]) {
        delete env[name];
      }
      const result = spawnSync(process.execPath, [RUNNER, "green.test.ts"], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...env,
          FACTORY_LEASE_DB: dbPath,
          [TESTS_GATE_WAIT_ENV]: "1",
          [TESTS_GATE_REFUSAL_PATH_ENV]: record,
        },
      });
      expect(result.status).toBe(126);
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      expect(
        (output.split(/\r?\n/)[0] ?? "").startsWith(
          "tests gate: lease wait exceeded:",
        ),
      ).toBe(true);
      const holders = gateRefusalHolders(fs.readFileSync(record, "utf8"));
      expect(holders).toHaveLength(1);
      expect(holders?.[0]).toContain(`held by pid ${process.pid}`);
    } finally {
      await release();
    }
  });

  it("records a forced miss against a held tests-gate as infra through turbo despite absent JUnit", async () => {
    const cache = makeTmp("turbo-cache-");
    const pkg = miniPackage();
    fs.mkdirSync(path.join(pkg, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(pkg, ".factory", "repo.yaml"),
      [
        "baseBranch: main",
        "gates:",
        "  - id: tests",
        "    command: bun test",
        "    semaphores: [tests-gate]",
        "semaphores:",
        "  - name: tests-gate",
        "    max: 2",
        "",
      ].join("\n"),
    );
    const configPath = path.join(pkg, ".factory", "repo.yaml");
    const dbPath = path.join(makeTmp("lease-"), "leases.sqlite");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const occupyMachineGate = () =>
      acquireLease(
        {
          semaphores: [
            {
              name: "tests-gate",
              max: 2,
              declaredIn: configPath,
              scope: repoLeaseScope(pkg),
            },
          ],
          priority: 0,
          waitLimitMs: 5_000,
        },
        { dbPath },
      );
    const first = await occupyMachineGate();
    const second = await occupyMachineGate();
    try {
      const result = await withForcedGateWait(() =>
        cached(pkg, "fast", cache, junit, undefined, dbPath),
      );
      expect(result.code).toBe(126);
      expect(result.output).toContain(
        "suite fast: tests-gate lease refusal (infra):",
      );
      expect(result.output).toContain(`held by pid ${process.pid}`);
      expect(fs.existsSync(junit)).toBe(false);
    } finally {
      await first.release();
      await second.release();
    }
  });

  it("stale refusal evidence cannot impersonate admission failure on a green run", () => {
    const cache = makeTmp("turbo-cache-");
    const pkg = miniPackage();
    const record = path.join(pkg, REFUSAL_REL);
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(record, FORGED_RECORD);
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const result = cached(pkg, "fast", cache, junit);
    expect(result.code).toBe(0);
    expect(result.output).not.toContain("tests-gate lease refusal (infra)");
  });

  it("a red test that forges a refusal record beside its report stays a red run", () => {
    const cache = makeTmp("turbo-cache-");
    const pkg = miniPackage();
    fs.writeFileSync(
      path.join(pkg, "test", "a.test.ts"),
      [
        'import { expect, it } from "bun:test";',
        'import fs from "node:fs";',
        'import path from "node:path";',
        'it("forges a refusal", () => {',
        `  const record = path.join(import.meta.dir, "../${REFUSAL_REL}");`,
        "  fs.mkdirSync(path.dirname(record), { recursive: true });",
        `  fs.writeFileSync(record, ${JSON.stringify(FORGED_RECORD)});`,
        "  expect(1).toBe(2);",
        "});",
        "",
      ].join("\n"),
    );
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const result = cached(pkg, "fast", cache, junit);
    expect(result.code).toBe(1);
    expect(result.output).not.toContain("tests-gate lease refusal (infra)");
    expect(fs.readFileSync(junit, "utf8")).toContain("<failure");
  });
});
