import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { createRealHarnesses } from "../../src/cli/harnesses.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { currentSandbox } from "../../src/core/sandbox.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { runGoal } from "../../src/kernel/launch.js";
import { prepareLaunch } from "../../src/kernel/launch-setup.js";
import { PreflightError } from "../../src/kernel/preflight.js";
import { testPriceSource } from "../helpers/price-source.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  cleanup,
  type E2EGoal,
  expectLaunch,
  makeGoal,
  stateOf,
} from "../kernel/e2e-helpers.js";
import { outcome } from "../kernel/test-env.js";
import { createAcpxStub } from "./acpx-stub.js";
import { BWRAP, bwrapBase, recordingWrapper } from "./sandbox-helpers.js";

const CUSTOM_TYPE_PROCESS = [
  "flows:",
  "  feature:",
  "    steps:",
  "      - id: implement",
  "        prompt: implementer",
  "        schema: implement",
  "        alias: implementer",
  "taskTypes:",
  "  feature:",
  "    flow: feature",
  "    kind: development",
  "    schema: outcome",
  "    group: delivery",
  "    useWhen: a feature-sized change that ships after one implement turn",
  "",
].join("\n");

const CUSTOM_TASK = [
  "---",
  "slug: feat",
  "title: Create feat.txt",
  "type: feature",
  "deps: []",
  "source: front",
  "---",
  "",
  "Create feat.txt.",
  "",
  "Done when: feat.txt exists.",
  "",
].join("\n");

/** Fake worker binary that writes feat.txt + outcome.yaml inside the turn. */
function sandboxAgent(dir: string, goalDir: string): string {
  const binary = path.join(dir, "fake-worker-goal.js");
  const pack = path.join(goalDir, contextPackRelPath(1));
  fs.writeFileSync(
    binary,
    `#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
const cwd = process.cwd();
if (process.env.FACTORY_SANDBOX_MARKER !== "wrapped") {
  throw new Error("expected FACTORY_SANDBOX_MARKER=wrapped");
}
const message = fs.readFileSync(0, "utf8");
const match = /- outcome: (.+)/.exec(message);
const rawOutcomePath = (match?.[1] ?? "").split(String.fromCharCode(96)).join("").trim();
const folderStep = /steps\\/([^/]+)\\//.exec(rawOutcomePath)?.[1] ?? "";
const recordStep = path.basename(path.dirname(path.dirname(rawOutcomePath)));
const stepName = folderStep || recordStep;
const isFront = stepName === "front" || stepName.includes("-front-");
const isInfra = stepName === "infra" || stepName.includes("-infra-");
if (rawOutcomePath && isFront) {
  fs.mkdirSync(path.dirname(${JSON.stringify(pack)}), { recursive: true });
  fs.writeFileSync(${JSON.stringify(pack)}, "# Front pack\\n\\n- one file\\n", "utf8");
  fs.writeFileSync(${JSON.stringify(path.join(goalDir, "class.yaml"))}, "class: task\\nslug: feat\\n", "utf8");
  fs.mkdirSync(${JSON.stringify(path.join(goalDir, "tasks"))}, { recursive: true });
  fs.writeFileSync(${JSON.stringify(path.join(goalDir, "tasks/feat.md"))}, ${JSON.stringify(CUSTOM_TASK)}, "utf8");
  fs.writeFileSync(rawOutcomePath, "status: done\\nsummary: classified task\\nconcerns: []\\nforward: []\\n");
} else if (rawOutcomePath && isInfra) {
  fs.writeFileSync(${JSON.stringify(path.join(goalDir, "infra.yaml"))}, "gates: []\\n", "utf8");
  fs.writeFileSync(rawOutcomePath, "status: done\\nsummary: infra verified\\nconcerns: []\\nforward: []\\n");
} else {
  fs.writeFileSync(path.join(cwd, "feat.txt"), "feat\\n", "utf8");
  if (rawOutcomePath) {
    fs.writeFileSync(
      rawOutcomePath,
      "ending:\\n  ending: integrate\\nsummary: feat implemented\\nchangeSummary: feat implemented\\nconcerns: []\\nforward: []\\n",
    );
  }
}
`,
    { mode: 0o755 },
  );
  return binary;
}

async function customGoal(
  opts: { wrappedGate?: boolean } = {},
): Promise<E2EGoal> {
  const goal = makeGoal({ classYaml: null, processYaml: CUSTOM_TYPE_PROCESS });
  const repoFile = path.join(goal.repo.dir, ".factory/repo.yaml");
  const repoConfig = yaml.parse(fs.readFileSync(repoFile, "utf8")) as Record<
    string,
    unknown
  >;
  goal.repo.writeFile(
    ".factory/repo.yaml",
    yaml.stringify({
      ...repoConfig,
      requireGates: true,
      gates: [
        { id: "feat-file", command: "test -f feat.txt" },
        ...(opts.wrappedGate
          ? [
              {
                id: "gate-wrapped",
                command: 'test "$FACTORY_SANDBOX_MARKER" = wrapped',
              },
            ]
          : []),
      ],
    }),
  );
  goal.repo.commit("sandbox gate");
  const configs = loadConfigs(goal.repo.dir);
  const paths = resolveGoalPaths(configs, goal.repo.dir, "demo");
  fs.mkdirSync(paths.worktreeRoot, { recursive: true });
  fs.mkdirSync(paths.sessionsDir, { recursive: true });
  return goal;
}

function writeRunConfig(goal: E2EGoal, patch: Record<string, unknown>): void {
  const file = path.join(goal.repo.dir, ".factory/run.yaml");
  const config = yaml.parse(fs.readFileSync(file, "utf8")) as Record<
    string,
    unknown
  >;
  goal.repo.writeFile(
    ".factory/run.yaml",
    yaml.stringify({ ...config, ...patch }),
  );
  goal.repo.commit("run config");
}

describe("sandboxed run wraps every child of the launch", () => {
  it.skipIf(!BWRAP)(
    "wraps worker turns, probes, git and gates through one configured wrapper",
    async () => {
      const wrapperDir = makeTmp("sandbox-e2e-");
      const prevTmp = {
        TMPDIR: process.env.TMPDIR,
        TMP: process.env.TMP,
        TEMP: process.env.TEMP,
      };
      const log = path.join(wrapperDir, "invocations.log");
      let goal: E2EGoal | undefined;
      let stub: ReturnType<typeof createAcpxStub> | undefined;
      try {
        goal = await customGoal({ wrappedGate: true });
        const scopedTmp = path.join(wrapperDir, "tmp");
        fs.mkdirSync(scopedTmp, { recursive: true });
        process.env.TMPDIR = scopedTmp;
        process.env.TMP = scopedTmp;
        process.env.TEMP = scopedTmp;
        const paths = resolveGoalPaths(
          loadConfigs(goal.repo.dir),
          goal.repo.dir,
          "demo",
        );
        const agent = sandboxAgent(wrapperDir, goal.goalDir);
        stub = createAcpxStub({
          nestedAgent: { binary: agent },
          models: [{ id: "fake/m1", effort: [] }],
        });
        const workerBinary = stub.binary;
        const base = bwrapBase();
        const writable = [
          scopedTmp,
          goal.repo.dir,
          paths.worktreeRoot,
          paths.sessionsDir,
          paths.recordsRoot,
        ];
        writeRunConfig(goal, {
          aliases: {
            architect: { harness: "worker", model: "fake/m1" },
            pm: { harness: "worker", model: "fake/m1" },
            implementer: { harness: "worker", model: "fake/m1" },
            "implementer-b": { harness: "worker", model: "fake/m1" },
            researcher: { harness: "worker", model: "fake/m1" },
            reviewer: { harness: "worker", model: "fake/m1" },
            qa: { harness: "worker", model: "fake/m1" },
            steward: { harness: "worker", model: "fake/m1" },
            "plan-checker": { harness: "worker", model: "fake/m1" },
            intent: { harness: "worker", model: "fake/m1" },
            "plan-reviewer": { harness: "worker", model: "fake/m1" },
            "pack-preparer": { harness: "worker", model: "fake/m1" },
            digest: { harness: "worker", model: "fake/m1" },
          },
          harnesses: {
            worker: {
              acpx: { agent: "worker" },
              binary: workerBinary,
              compaction: { enabled: false, reason: "stub" },
            },
          },
          sandbox: {
            binary: recordingWrapper(wrapperDir, log),
            args: [
              ...base.args,
              ...writable.flatMap((dir) => ["--bind", dir, dir]),
              "--setenv",
              "FACTORY_SANDBOX_MARKER",
              "wrapped",
            ],
          },
        });

        const result = await runGoal({
          repo: goal.repo.dir,
          goal: "demo",
          iterations: 1,
          harnessFactory: (ctx) => createRealHarnesses(ctx),
          binaries: { worker: workerBinary },
          priceSource: testPriceSource(goal.repo.dir),
        });
        expect(result.stop).toBe("done");
        expect(result.state.goal).toBe("done");
        expect(result.state.tasks.feat?.status).toBe("merged");

        const lines = fs
          .readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean);
        expect(lines.length).toBeGreaterThanOrEqual(4);
        // The wrapper carried the harness, git and gate commands alike.
        expect(lines.some((line) => line.includes(workerBinary))).toBe(true);
        expect(lines.some((line) => /--\s+git(\s|$)/.test(line))).toBe(true);
        expect(lines.some((line) => line.includes("test -f feat.txt"))).toBe(
          true,
        );
        // Git merged feat.txt onto the goal branch inside the wrapper.
        expect(fs.existsSync(path.join(paths.goalCheckout, "feat.txt"))).toBe(
          true,
        );
      } finally {
        for (const key of ["TMPDIR", "TMP", "TEMP"] as const) {
          if (prevTmp[key] === undefined) delete process.env[key];
          else process.env[key] = prevTmp[key]!;
        }
        stub?.cleanup();
        if (goal) cleanup(goal);
        removeTreeSync(wrapperDir);
      }
    },
  );

  it("runs the same goal without a sandbox block", async () => {
    const goal = await customGoal();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        const pack = path.join(goal.goalDir, contextPackRelPath(1));
        fs.mkdirSync(path.dirname(pack), { recursive: true });
        fs.writeFileSync(pack, "# Front pack\n\n- one file\n", "utf8");
        fs.writeFileSync(
          path.join(goal.goalDir, "class.yaml"),
          "class: task\nslug: feat\n",
          "utf8",
        );
        ctx.writeOutcome(outcome({ summary: "classified task" }));
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        expect(req.session).toBeDefined();
        fs.mkdirSync(path.join(goal.goalDir, "tasks"), { recursive: true });
        fs.writeFileSync(
          path.join(goal.goalDir, "tasks/feat.md"),
          CUSTOM_TASK,
          "utf8",
        );
        ctx.writeOutcome(outcome({ summary: "typed the task" }));
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "feat.txt"), "feat\n", "utf8");
        ctx.writeOutcome({
          ending: { ending: "integrate" },
          summary: "feat implemented",
          changeSummary: "feat implemented",
          concerns: [],
          forward: [],
        });
        return fakeTurnResult(req);
      });
      await expectLaunch(0, goal.repo, harness, 3);
      const state = await stateOf(goal.goalDir);
      expect(state.goal).toBe("done");
      expect(state.tasks.feat?.status).toBe("merged");
    } finally {
      cleanup(goal);
    }
  });
});

describe("sandbox pre-flight", () => {
  it("refuses a configured wrapper whose binary is missing", async () => {
    const goal = makeGoal();
    try {
      const file = path.join(goal.repo.dir, ".factory/run.yaml");
      writeRunConfig(goal, {
        sandbox: { binary: "/nonexistent/factory-sandbox" },
      });
      const failed = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: new FakeHarness({ id: "fake" }) },
        baseGates: false,
      }).catch((err) => err);
      expect(failed).toBeInstanceOf(PreflightError);
      expect((failed as PreflightError).findings).toContainEqual({
        file,
        key: "sandbox.binary",
        scope: "blocking",
        message:
          'sandbox binary "/nonexistent/factory-sandbox" is not executable or not on PATH',
      });
    } finally {
      cleanup(goal);
    }
  });

  it("carries the configured wrapper into pre-flight probes", async () => {
    const goal = makeGoal();
    const sandbox = { binary: process.execPath, args: ["--version"] };
    const probeSandboxes: Array<ReturnType<typeof currentSandbox>> = [];
    const authSandboxes: Array<ReturnType<typeof currentSandbox>> = [];
    let prepared: Awaited<ReturnType<typeof prepareLaunch>> | undefined;
    try {
      writeRunConfig(goal, { sandbox });
      const harness = new FakeHarness({ id: "fake" });
      harness.probe = async () => {
        probeSandboxes.push(currentSandbox());
        return { listed: true, available: [], effort: null };
      };
      harness.auth = async () => {
        authSandboxes.push(currentSandbox());
        return { ok: true };
      };
      prepared = await prepareLaunch({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: harness },
        baseGates: false,
        priceSource: testPriceSource(goal.repo.dir),
      });
      expect(probeSandboxes.length).toBeGreaterThan(0);
      expect(authSandboxes.length).toBeGreaterThan(0);
      for (const seen of [...probeSandboxes, ...authSandboxes]) {
        expect(seen).toEqual(sandbox);
      }
    } finally {
      await prepared?.finish();
      cleanup(goal);
    }
  });
});
