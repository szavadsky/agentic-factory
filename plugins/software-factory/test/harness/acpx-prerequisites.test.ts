import { describe, expect, it, setDefaultTimeout } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import type { Harness } from "../../src/harness/types.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import { type PreflightInput, preflight } from "../../src/kernel/preflight.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { createAcpxStub } from "./acpx-stub.js";
import type { AcpxStub } from "./acpx-stub-types.js";
import { preflightRefusal } from "../kernel/preflight-helpers.js";

if (process.platform === "win32") setDefaultTimeout(60_000);

const FIXTURES = path.resolve(import.meta.dir, "../fixtures/acpx");

function fixtureRun(name: string): string {
  return fs.readFileSync(path.join(FIXTURES, name), "utf8");
}

async function fixtureRepo(runYaml: string) {
  const repo = createTmpRepo();
  repo.writeFile(
    ".factory/repo.yaml",
    "baseBranch: main\nartifactRoot: .factory/artifacts\nsetup: []\ngates: []\n",
  );
  repo.commit("factory config");
  const runConfigPath = path.join(repo.dir, ".factory", "run-acpx.yaml");
  fs.writeFileSync(runConfigPath, runYaml, "utf8");
  const configs = loadConfigs(repo.dir, { runConfigPath });
  const base = path.basename(repo.dir);
  configs.run.sessions.dir = path.join(
    path.dirname(repo.dir),
    `${base}-sessions`,
  );
  configs.run.worktreeRoot = path.join(
    path.dirname(repo.dir),
    `${base}-worktrees`,
  );
  const paths = resolveGoalPaths(configs, repo.dir, "self-acpx");
  fs.mkdirSync(paths.goalDir, { recursive: true });
  fs.writeFileSync(path.join(paths.goalDir, "intent.md"), "# Goal\n", "utf8");
  const store = createFolderStore(paths.goalDir, undefined, {});
  await store.ensureLayout();
  return { repo, configs, paths, store };
}

function acpxHarness(
  configs: ReturnType<typeof loadConfigs>,
  stub: AcpxStub,
  id: string,
): AcpxHarness {
  const acpx = configs.run.harnesses?.[id]?.acpx;
  if (!acpx) throw new Error(`fixture has no acpx binding for "${id}"`);
  return new AcpxHarness({
    retention: "short",
    id,
    binary: stub.binary,
    sessionDir: path.dirname(stub.binary),
    acpx,
  });
}

function selectedHarness(configs: ReturnType<typeof loadConfigs>): string {
  const id = Object.values(configs.run.aliases)[0]?.harness;
  if (!id) throw new Error("fixture has no configured alias");
  return id;
}

async function positionalFixture(stub: AcpxStub): Promise<{
  repo: ReturnType<typeof createTmpRepo>;
  input: PreflightInput;
}> {
  const { repo, configs, paths, store } = await fixtureRepo(
    fixtureRun("positional-run.yaml"),
  );
  const id = selectedHarness(configs);
  const harnesses = new Map<string, Harness>([
    [id, acpxHarness(configs, stub, id)],
  ]);
  return {
    repo,
    input: {
      configs,
      paths,
      store,
      harnesses,
      binaries: { [id]: stub.binary },
      baseGates: false,
    },
  };
}

describe("acpx prerequisites on the built-in positional route", () => {
  it("names a missing downstream launcher before dispatch, with no prompt", async () => {
    const stub = createAcpxStub({
      models: [{ id: "model-a", effort: [] }],
      sessionsNewError:
        'failed to launch agent "fake-harness acp": spawn fake-harness ENOENT',
    });
    const f = await positionalFixture(stub);
    try {
      const err = await preflightRefusal(f.input);
      expect(err.report).toContain("spawn fake-harness ENOENT");
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          message: expect.stringContaining("spawn fake-harness ENOENT"),
        }),
      );
      expect(stub.invocations().some((args) => args.includes("-s"))).toBe(
        false,
      );
      expect(stub.sessionNames()).toEqual([]);
    } finally {
      f.repo.cleanup();
    }
  }, 180_000);

  it("names a failed adapter startup before dispatch, with no prompt", async () => {
    const stub = createAcpxStub({
      models: [{ id: "model-a", effort: [] }],
      sessionsNewError: "ACP adapter failed to start: handshake timed out",
    });
    const f = await positionalFixture(stub);
    try {
      const err = await preflightRefusal(f.input);
      expect(err.report).toContain("failed to start");
      expect(stub.invocations().some((args) => args.includes("-s"))).toBe(
        false,
      );
      expect(stub.sessionNames()).toEqual([]);
    } finally {
      f.repo.cleanup();
    }
  }, 180_000);

  it("creates one no-prompt session for the positional route", async () => {
    const stub = createAcpxStub({
      models: [{ id: "model-a", effort: [] }],
    });
    const f = await positionalFixture(stub);
    try {
      await preflight(f.input);
      const id = selectedHarness(f.input.configs);
      const agent = f.input.configs.run.harnesses?.[id]?.acpx?.agent;
      if (!agent) throw new Error(`fixture has no agent for "${id}"`);
      const creates = stub
        .invocations()
        .filter((args) => args.includes("sessions") && args.includes("new"));
      expect(creates).toHaveLength(1);
      expect(creates[0]).toContain(agent);
      expect(creates[0]).not.toContain("--agent");
      expect(stub.invocations().some((args) => args.includes("-s"))).toBe(
        false,
      );
      expect(stub.sessionNames()).toEqual([]);
    } finally {
      f.repo.cleanup();
    }
  }, 180_000);

  it("does not probe an acpx block no alias selects", async () => {
    const stub = createAcpxStub({
      models: [{ id: "model-a", effort: [] }],
      sessionsNewError:
        'failed to launch agent "fake-harness acp": spawn fake-harness ENOENT',
    });
    const { repo, configs, paths, store } = await fixtureRepo(
      fixtureRun("unused-run.yaml"),
    );
    try {
      const [unused] = Object.keys(configs.run.harnesses ?? {});
      if (!unused) throw new Error("fixture declares no acpx block");
      await preflight({
        configs,
        paths,
        store,
        harnesses: new Map<string, Harness>([
          ["omp", new FakeHarness({ id: "omp" })],
          [unused, acpxHarness(configs, stub, unused)],
        ]),
        binaries: { omp: process.execPath, [unused]: stub.binary },
        baseGates: false,
      });
      expect(stub.invocations()).toEqual([]);
    } finally {
      repo.cleanup();
    }
  }, 180_000);
});
