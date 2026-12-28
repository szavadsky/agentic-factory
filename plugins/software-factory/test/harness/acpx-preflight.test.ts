import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  createRealHarnesses,
  resolveHarnessBinaries,
} from "../../src/cli/harnesses.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import type { Harness } from "../../src/harness/types.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import { type PreflightInput, preflight } from "../../src/kernel/preflight.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { createAcpxStub } from "./acpx-stub.js";
import type { AcpxStub, AcpxStubModel } from "./acpx-stub-types.js";
import { preflightRefusal } from "../kernel/preflight-helpers.js";

const LIVE_MODELS: AcpxStubModel[] = [
  { id: "model-a", effort: ["none", "high", "default"] },
  { id: "model-b", effort: ["low", "medium"] },
];

interface RunSpec {
  pmModel?: string;
  pmEffort?: string;
  reviewerEffort?: string;
}

function runConfig(spec: RunSpec = {}): string {
  const pmModel = spec.pmModel ?? "model-a";
  return `aliases:
  architect: { harness: worker, model: arch, effort: high }
  pm: { harness: fake-harness, model: ${pmModel}${spec.pmEffort ? `, effort: ${spec.pmEffort}` : ""} }
  digest: { harness: fake-harness, model: model-a }
  implementer: { harness: fake-harness, model: model-a }
  implementer-b: { harness: fake-harness, model: model-a }
  researcher: { harness: fake-harness, model: model-a }
  reviewer: { harness: fake-harness, model: model-a${spec.reviewerEffort ? `, effort: ${spec.reviewerEffort}` : ""} }
  qa: { harness: fake-harness, model: model-a }
  steward: { harness: fake-harness, model: model-a }
  plan-checker: { harness: fake-harness, model: model-a }
  intent: { harness: fake-harness, model: model-a }
  plan-reviewer: { harness: fake-harness, model: model-a }
  pack-preparer: { harness: fake-harness, model: model-a }
harnesses:
  worker: { acpx: { agent: worker } }
  fake-harness:
    acpx:
      agent: fake-harness
      effort:
        configId: effort
        modelBases: { model-a: [none, high, default] }
    compaction: { enabled: false, reason: fake harness has no compact command }
limits: { iterations: 1 }
`;
}

async function fixture(
  text: string,
  stub: AcpxStub,
): Promise<{
  repo: ReturnType<typeof createTmpRepo>;
  input: PreflightInput;
  configs: ReturnType<typeof loadConfigs>;
}> {
  const repo = createTmpRepo();
  repo.writeFile(
    ".factory/repo.yaml",
    "baseBranch: main\nartifactRoot: .factory/artifacts\nsetup: []\ngates: []\n",
  );
  repo.commit("factory config");
  const runConfigPath = path.join(repo.dir, ".factory", "run-acpx.yaml");
  fs.writeFileSync(runConfigPath, text, "utf8");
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
  const harnesses = new Map<string, Harness>([
    [
      "worker",
      new FakeHarness({ id: "worker", probe: { effort: ["low", "high"] } }),
    ],
    [
      "fake-harness",
      new AcpxHarness({
        retention: "short",
        id: "fake-harness",
        binary: stub.binary,
        sessionDir: path.dirname(stub.binary),
        acpx: configs.run.harnesses!["fake-harness"]!.acpx!,
      }),
    ],
  ]);
  return {
    repo,
    configs,
    input: {
      configs,
      paths,
      store,
      harnesses,
      binaries: { worker: process.execPath, "fake-harness": stub.binary },
      baseGates: false,
    },
  };
}

function sessionCalls(stub: AcpxStub, verb: "new" | "show" | "close") {
  return stub
    .invocations()
    .filter((args) => args.includes("sessions") && args.includes(verb));
}

describe("acpx live pre-flight", () => {
  acpxLivePreFlightPart1();
  acpxLivePreFlightPart2();
  acpxLivePreFlightPart3();
  acpxLivePreFlightPart4();
  acpxLivePreFlightPart5();

  acpxLivePreFlightPart6();
});

describe("acpx harness registry", () => {
  it("binds harness ids from run config with no code", () => {
    const harnesses = createRealHarnesses({
      retention: "short",
      sessionDir: "/tmp/sessions",
      harnesses: {
        nova: {
          acpx: {
            agent: "nova",
            effort: { configId: "nova_level" },
          },
          compaction: { enabled: true },
        },
        "fake-harness": {
          acpx: { agent: "fake-harness acp", raw: true },
          compaction: { enabled: true },
        },
      },
    });
    expect(harnesses.nova).toBeInstanceOf(AcpxHarness);
    expect(harnesses.nova!.id).toBe("nova");
    expect(harnesses["fake-harness"]).toBeInstanceOf(AcpxHarness);
    expect(harnesses["fake-harness"]!.id).toBe("fake-harness");
    expect(Object.keys(harnesses).sort()).toEqual(["fake-harness", "nova"]);
  });

  it("registers no native fake-harness adapter", () => {
    const harnesses = createRealHarnesses({
      retention: "short",
      sessionDir: "/tmp/sessions",
    });
    expect(harnesses).toEqual({});
    expect(harnesses["fake-harness"]).toBeUndefined();
  });

  it("resolves a raw harness binary from its configured command", () => {
    const binaries = resolveHarnessBinaries({
      nova: {
        acpx: { agent: "/opt/nova-test/bin/nova acp", raw: true },
        compaction: { enabled: true },
      },
      plain: { acpx: { agent: "plain" }, compaction: { enabled: true } },
    });
    expect(binaries.nova).toBe("/opt/nova-test/bin/nova");
    // A positional agent is served by the acpx dispatcher, whatever it is here.
    expect(typeof binaries.plain).toBe("string");
    expect(binaries.plain!.length).toBeGreaterThan(0);
  });
});

function acpxLivePreFlightPart1() {
  it("rejects max against the model's live values", async () => {
    const stub = createAcpxStub({
      models: LIVE_MODELS,
      effortConfigId: "effort",
    });
    const failed = await fixture(runConfig({ pmEffort: "max" }), stub);
    try {
      const err = await preflightRefusal(failed.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.pm.effort",
          file: expect.stringContaining(path.join(".factory", "run-acpx.yaml")),
        }),
      );
      expect(err.report).toContain(
        'effort "max" is not supported; model accepts: none, high, default',
      );
      expect(stub.sessionNames()).toEqual([]);
    } finally {
      failed.repo.cleanup();
    }
  });
}

function acpxLivePreFlightPart2() {
  it("refuses an effort the live probe does not list", async () => {
    const stub = createAcpxStub({
      models: LIVE_MODELS,
      effortConfigId: "effort",
    });
    const failed = await fixture(
      runConfig({ pmEffort: "high", reviewerEffort: "highest" }),
      stub,
    );
    try {
      const err = await preflightRefusal(failed.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.reviewer.effort",
          file: expect.stringContaining(path.join(".factory", "run-acpx.yaml")),
        }),
      );
      expect(err.report).toContain(
        'effort "highest" is not supported; model accepts: none, high, default',
      );
    } finally {
      failed.repo.cleanup();
    }
  });
}

function acpxLivePreFlightPart3() {
  it("rejects an unlisted model and names the live model list", async () => {
    const stub = createAcpxStub({
      models: LIVE_MODELS,
      effortConfigId: "effort",
    });
    const f = await fixture(runConfig({ pmModel: "ghost-model" }), stub);
    try {
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.pm.model",
          message:
            'model "ghost-model" is not listed by harness "fake-harness"; available models: model-a, model-b',
        }),
      );
      expect(err.report).toContain("available models: model-a, model-b");
      expect(stub.sessionNames()).toEqual([]);
    } finally {
      f.repo.cleanup();
    }
  });
}

function acpxLivePreFlightPart4() {
  it("refuses an unlisted effort in fallbacks", async () => {
    const stub = createAcpxStub({
      models: LIVE_MODELS,
      effortConfigId: "effort",
    });
    const text = `aliases:
  architect: { harness: fake-harness, model: model-a }
  pm: { harness: fake-harness, model: model-a, fallbacks: [{ model: model-b, effort: highest }] }
  digest: { harness: fake-harness, model: model-a }
  implementer: { harness: fake-harness, model: model-a }
  implementer-b: { harness: fake-harness, model: model-b }
  researcher: { harness: fake-harness, model: model-a }
  reviewer: { harness: fake-harness, model: model-a }
  qa: { harness: fake-harness, model: model-a }
  steward: { harness: fake-harness, model: model-a }
  plan-checker: { harness: fake-harness, model: model-a }
  intent: { harness: fake-harness, model: model-a }
  plan-reviewer: { harness: fake-harness, model: model-a }
  pack-preparer: { harness: fake-harness, model: model-a }
harnesses:
  fake-harness:
    acpx:
      agent: fake-harness
      effort: { configId: effort }
    compaction: { enabled: false, reason: fake harness has no compact command }
limits: { iterations: 1 }
`;
    const f = await fixture(text, stub);
    try {
      const warns = await preflight(f.input);
      expect(warns.findingWarnings).toContainEqual(
        expect.objectContaining({
          key: "aliases.pm.fallbacks.0.effort",
          message: expect.stringContaining(
            'effort "highest" is not supported; model accepts: low, medium',
          ),
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
}

function acpxLivePreFlightPart5() {
  it("splits a declared model suffix, probes the wire id, and validates its live level", async () => {
    const stub = createAcpxStub({
      models: LIVE_MODELS,
      effortConfigId: "effort",
    });
    const f = await fixture(runConfig({ pmModel: "model-a-high" }), stub);
    try {
      await preflight(f.input);
      const create = sessionCalls(stub, "new")[0]!;
      expect(create[create.indexOf("--model") + 1]).toBe("model-a");
    } finally {
      f.repo.cleanup();
    }
  });
}

function acpxLivePreFlightPart6() {
  it("sends no live prompt: prompt-phase failures cannot refuse a leg", async () => {
    const stub = createAcpxStub({
      models: LIVE_MODELS,
      errorAfterResult: { code: 401, message: "Unauthorized: expired api key" },
      promptExitCode: 1,
    });
    const f = await fixture(runConfig(), stub);
    try {
      await preflight(f.input);
      expect(stub.invocations().some((args) => args.includes("-s"))).toBe(
        false,
      );
      expect(stub.sessionNames()).toEqual([]);
    } finally {
      f.repo.cleanup();
    }
  });
}

describe("acpx auth probe", () => {
  function authHarness(stub: ReturnType<typeof createAcpxStub>) {
    return new AcpxHarness({
      retention: "short",
      id: "fake-harness",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: { agent: "fake-harness" },
    });
  }

  function invocations(stub: ReturnType<typeof createAcpxStub>) {
    return stub.invocations();
  }

  it("blesses a selectable model with no live prompt", async () => {
    const stub = createAcpxStub({ models: [{ id: "model-a", effort: [] }] });
    try {
      const harness = authHarness(stub);
      const res = await harness.auth({ id: "model-a" });
      expect(res.ok).toBe(true);
      const calls = invocations(stub);
      expect(calls.some((args) => args.includes("new"))).toBe(true);
      expect(calls.some((args) => args.includes("-s"))).toBe(false);
    } finally {
      stub.cleanup();
    }
  });

  it("refuses a model the agent does not advertise as transient", async () => {
    const stub = createAcpxStub({ models: [{ id: "model-a", effort: [] }] });
    try {
      const harness = authHarness(stub);
      const res = await harness.auth({ id: "model-zzz" });
      expect(res.ok).toBe(false);
      expect(res.fault).toBe("transient");
      expect(res.details).toContain("did not advertise that model");
      const calls = invocations(stub);
      expect(calls.some((args) => args.includes("-s"))).toBe(false);
    } finally {
      stub.cleanup();
    }
  });

  it("maps a missing credential to a config fault", async () => {
    const stub = createAcpxStub({
      models: [{ id: "model-a", effort: [] }],
      sessionsNewError:
        "missing credential for agent fake-harness: no credential configured",
    });
    try {
      const harness = authHarness(stub);
      const res = await harness.auth({ id: "model-a" });
      expect(res.ok).toBe(false);
      expect(res.fault).toBe("config");
      expect(res.details).toContain("missing credential");
    } finally {
      stub.cleanup();
    }
  });

  it("maps a non-missing auth failure to transient", async () => {
    const stub = createAcpxStub({
      models: [{ id: "model-a", effort: [] }],
      sessionsNewError: "401 Unauthorized: invalid api key",
    });
    try {
      const harness = authHarness(stub);
      const res = await harness.auth({ id: "model-a" });
      expect(res.ok).toBe(false);
      expect(res.fault).toBe("transient");
    } finally {
      stub.cleanup();
    }
  });

  it("maps a missing downstream launcher to a config fault", async () => {
    const stub = createAcpxStub({
      models: [{ id: "model-a", effort: [] }],
      sessionsNewError:
        'failed to launch agent "fake-harness acp": spawn fake-harness ENOENT',
    });
    try {
      const harness = authHarness(stub);
      const res = await harness.auth({ id: "model-a" });
      expect(res.ok).toBe(false);
      expect(res.fault).toBe("config");
      expect(res.details).toContain("spawn fake-harness ENOENT");
    } finally {
      stub.cleanup();
    }
  });

  it("maps an adapter that exits before initialize to a config fault", async () => {
    const stub = createAcpxStub({
      models: [{ id: "model-a", effort: [] }],
      sessionsNewError:
        "ACP agent exited before initialize completed (exit=1, signal=null): boom",
    });
    try {
      const harness = authHarness(stub);
      const res = await harness.auth({ id: "model-a" });
      expect(res.ok).toBe(false);
      expect(res.fault).toBe("config");
      expect(res.details).toContain("exited before initialize");
    } finally {
      stub.cleanup();
    }
  });

  it("reuses the probe session creation for auth", async () => {
    const stub = createAcpxStub({ models: [{ id: "model-a", effort: [] }] });
    try {
      const harness = authHarness(stub);
      await harness.probe({ id: "model-a" });
      const res = await harness.auth({ id: "model-a" });
      expect(res.ok).toBe(true);
      expect(sessionCalls(stub, "new")).toHaveLength(1);
    } finally {
      stub.cleanup();
    }
  });
});
