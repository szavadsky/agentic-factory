import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { createRealHarnesses } from "../../src/cli/harnesses.js";
import type { SandboxCommand } from "../../src/core/sandbox.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { runGoal } from "../../src/kernel/launch.js";
import { PreflightError } from "../../src/kernel/preflight.js";
import { testPriceSource } from "../helpers/price-source.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  cleanup,
  type E2EGoal,
  expectLaunch,
  makeGoal,
  outcome,
  stateOf,
} from "../kernel/e2e-helpers.js";

const BWRAP = Bun.which("bwrap");

const CUSTOM_TYPE_PROCESS = [
  "flows:",
  "  feature:",
  "    steps:",
  "      - id: implement",
  "        prompt: implementer",
  "        alias: implementer",
  "recordsGrant: [front]",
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

function bwrapBase(extraArgs: readonly string[] = []): SandboxCommand {
  if (!BWRAP) throw new Error("bwrap is not installed");
  return {
    binary: BWRAP,
    args: [
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--unshare-all",
      "--share-net",
      "--die-with-parent",
      ...extraArgs,
    ],
  };
}

function recordingWrapper(dir: string, log: string): string {
  if (!BWRAP) throw new Error("bwrap is not installed");
  const file = path.join(dir, "factory-sandbox");
  fs.writeFileSync(
    file,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(BWRAP)} "$@"\n`,
    { mode: 0o755 },
  );
  return file;
}

/** Fake omp binary that honors --cwd and writes feat.txt + outcome.yaml inside the turn. */
function fakeOmpForGoal(
  dir: string,
  goalDir: string,
  recordsRoot: string,
): string {
  const binary = path.join(dir, "fake-omp-goal.js");
  const pack = path.join(goalDir, contextPackRelPath(1));
  fs.writeFileSync(
    binary,
    `#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}
if (process.argv.includes("models") && process.argv.includes("--json")) {
  process.stdout.write(JSON.stringify({ models: [{ provider: "fake", id: "m1", selector: "fake/m1" }] }) + "\\n");
  process.exit(0);
}
if (process.argv.includes("--version")) {
  process.stdout.write("19.1.0\\n");
  process.exit(0);
}
if (process.argv.includes("token")) process.exit(0);

const cwd = argValue("--cwd") || process.cwd();
const seededRecord = path.join(${JSON.stringify(recordsRoot)}, "seeded", "record.yaml");
if (process.env.FACTORY_SANDBOX_MARKER !== "wrapped") {
  throw new Error("expected FACTORY_SANDBOX_MARKER=wrapped");
}
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
process.stdin.setEncoding("utf8");
let buf = "";
let prompted = false;
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (buf.includes("\\n")) {
    const idx = buf.indexOf("\\n");
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.type === "prompt") {
      prompted = true;
      const match = /[^\\s]+outcome\\.yaml/.exec(req.message);
      const rawOutcomePath = match?.[0] ?? "";
      const outcomePath = match?.[0]?.replace(/^[^/]+/, "");
      // The step is named by the record dir alone: a parent path may carry any slug.
      const recordDir = path.basename(path.dirname(rawOutcomePath));
      // Only a step named in process recordsGrant sees the seeded record.
      let recordVisible = false;
      try {
        recordVisible = fs.readFileSync(seededRecord, "utf8").trim() === "seeded";
      } catch {}
      if (recordVisible !== recordDir.includes("-front-")) {
        throw new Error("records visibility for " + rawOutcomePath + ": " + recordVisible);
      }
      // The seeded record is read-only even for the granted step.
      try {
        fs.appendFileSync(seededRecord, "tamper");
        throw new Error("records write for " + rawOutcomePath);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("records write")) throw err;
      }
      // Verify recordsRoot itself stays read-only inside the turn.
      let rootBlocked = false;
      try {
        fs.writeFileSync(path.join(${JSON.stringify(recordsRoot)}, "breach.txt"), "bad");
      } catch {
        rootBlocked = true;
      }
      if (!rootBlocked) throw new Error("turn wrote into recordsRoot!");
      if (outcomePath && recordDir.includes("-front-")) {
        fs.mkdirSync(path.dirname(${JSON.stringify(pack)}), { recursive: true });
        fs.writeFileSync(${JSON.stringify(pack)}, "# Front pack\\n\\n- one file\\n", "utf8");
        fs.writeFileSync(${JSON.stringify(path.join(goalDir, "class.yaml"))}, "class: task\\nslug: feat\\n", "utf8");
        fs.mkdirSync(${JSON.stringify(path.join(goalDir, "tasks"))}, { recursive: true });
        fs.writeFileSync(${JSON.stringify(path.join(goalDir, "tasks/feat.md"))}, ${JSON.stringify(CUSTOM_TASK)}, "utf8");
        fs.writeFileSync(outcomePath, "status: done\\nsummary: classified task\\nconcerns: []\\nforward: []\\n");
      } else if (outcomePath && recordDir.includes("-infra-")) {
        fs.writeFileSync(${JSON.stringify(path.join(goalDir, "infra.yaml"))}, "gates: []\\n", "utf8");
        fs.writeFileSync(outcomePath, "status: done\\nsummary: infra verified\\nconcerns: []\\nforward: []\\n");
      } else {
        fs.writeFileSync(path.join(cwd, "feat.txt"), "feat\\n", "utf8");
        fs.writeFileSync(path.join(cwd, "sandbox-marker.txt"), process.env.FACTORY_SANDBOX_MARKER || "unwrapped");
        if (outcomePath) {
          fs.writeFileSync(outcomePath, "status: done\\nsummary: feat implemented\\nconcerns: []\\nforward: []\\n");
        }
      }
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 10, output: 5 }, content: [{ type: "text", text: "ok" }] } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "prompt_result", id: req.id, status: "completed" }) + "\\n");
    } else if (req.type === "get_session_stats") {
      const tokens = prompted ? { input: 10, output: 5 } : { input: 0, output: 0 };
      process.stdout.write(JSON.stringify({ type: "response", id: req.id, success: true, data: { tokens } }) + "\\n");
    } else if (req.type === "get_last_assistant_text") {
      process.stdout.write(JSON.stringify({ type: "response", id: req.id, success: true, data: { text: "ok" } }) + "\\n");
    } else if (req.type === "get_state") {
      process.stdout.write(JSON.stringify({ type: "response", id: req.id, success: true, data: { sessionId: "s1" } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ type: "response", id: req.id, success: true, data: {} }) + "\\n");
    }
  }
});
`,
    { mode: 0o755 },
  );
  return binary;
}

async function customGoal(
  opts: { unwrappedGate?: boolean } = {},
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
        ...(opts.unwrappedGate
          ? [
              {
                id: "gate-unwrapped",
                command: 'test -z "$FACTORY_SANDBOX_MARKER"',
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

describe("sandboxed run leaves git and gates unwrapped", () => {
  it.skipIf(!BWRAP)(
    "wraps omp turns and probes per turn while git and gates run unwrapped",
    async () => {
      const wrapperDir = makeTmp("sandbox-e2e-");
      const prevTmp = {
        TMPDIR: process.env.TMPDIR,
        TMP: process.env.TMP,
        TEMP: process.env.TEMP,
      };
      const log = path.join(wrapperDir, "invocations.log");
      let goal: E2EGoal | undefined;
      try {
        goal = await customGoal({ unwrappedGate: true });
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
        const seededRecord = path.join(
          paths.recordsRoot,
          "seeded",
          "record.yaml",
        );
        fs.mkdirSync(path.dirname(seededRecord), { recursive: true });
        fs.writeFileSync(seededRecord, "seeded\n");
        const ompBinary = fakeOmpForGoal(
          wrapperDir,
          goal.goalDir,
          paths.recordsRoot,
        );
        const base = bwrapBase([
          "--setenv",
          "FACTORY_SANDBOX_MARKER",
          "wrapped",
        ]);
        writeRunConfig(goal, {
          aliases: {
            architect: { harness: "omp", model: "fake/m1" },
            pm: { harness: "omp", model: "fake/m1" },
            implementer: { harness: "omp", model: "fake/m1" },
            "implementer-b": { harness: "omp", model: "fake/m1" },
            researcher: { harness: "omp", model: "fake/m1" },
            reviewer: { harness: "omp", model: "fake/m1" },
            qa: { harness: "omp", model: "fake/m1" },
            steward: { harness: "omp", model: "fake/m1" },
            "plan-checker": { harness: "omp", model: "fake/m1" },
            intent: { harness: "omp", model: "fake/m1" },
            "plan-reviewer": { harness: "omp", model: "fake/m1" },
            "pack-preparer": { harness: "omp", model: "fake/m1" },
            digest: { harness: "omp", model: "fake/m1" },
          },
          harnesses: {
            omp: {
              binary: ompBinary,
              compaction: { enabled: false, reason: "stub" },
            },
          },
          sandbox: {
            binary: recordingWrapper(wrapperDir, log),
            args: base.args,
          },
        });

        const result = await runGoal({
          repo: goal.repo.dir,
          goal: "demo",
          iterations: 1,
          harnessFactory: (ctx) => createRealHarnesses(ctx),
          binaries: { omp: ompBinary },
          priceSource: testPriceSource(goal.repo.dir),
        });
        expect(result.stop).toBe("done");
        expect(result.state.goal).toBe("done");
        expect(result.state.tasks.feat?.status).toBe("merged");

        // Every sandbox invocation was for the harness (omp), never git or gates.
        const lines = fs
          .readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean);
        expect(lines.length).toBeGreaterThanOrEqual(2);
        for (const line of lines) {
          expect(line).toContain(ompBinary);
          expect(line).not.toContain("-- git ");
          expect(line).not.toContain("test -f feat.txt");
          expect(line).not.toContain("gate-unwrapped");
          expect(line).not.toContain(`--bind ${paths.recordsRoot} `);
        }
        // Git merged feat.txt onto the goal branch, proving git ran unwrapped.
        expect(fs.existsSync(path.join(paths.goalCheckout, "feat.txt"))).toBe(
          true,
        );
        expect(
          fs.readFileSync(
            path.join(paths.goalCheckout, "sandbox-marker.txt"),
            "utf8",
          ),
        ).toBe("wrapped");
      } finally {
        for (const key of ["TMPDIR", "TMP", "TEMP"] as const) {
          if (prevTmp[key] === undefined) delete process.env[key];
          else process.env[key] = prevTmp[key];
        }
        if (goal) cleanup(goal);
        fs.rmSync(wrapperDir, { recursive: true, force: true });
      }
    },
    90_000,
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
        ctx.writeOutcome(outcome({ summary: "feat implemented" }));
        return fakeTurnResult(req);
      });
      await expectLaunch(0, goal.repo, harness, 3);
      const state = await stateOf(goal.goalDir);
      expect(state.goal).toBe("done");
      expect(state.tasks.feat?.status).toBe("merged");
    } finally {
      cleanup(goal);
    }
  }, 90_000);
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
        message:
          'sandbox binary "/nonexistent/factory-sandbox" is not executable or not on PATH',
      });
    } finally {
      cleanup(goal);
    }
  });
});
