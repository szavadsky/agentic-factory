import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import {
  LaunchFolderSession,
  launchIdentityFor,
} from "../../src/kernel/agent/launch-folder.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { outcomeSchema } from "../../src/kernel/types.js";
import { recoverLaunch } from "../../src/kernel/recovery.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";
import { recordStart } from "./helpers.js";
import {
  cleanup,
  folderFiles,
  folderOf,
  implementerVars,
  large,
  STAGED_SCOUT_INGESTION,
} from "./launch-folder-helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

describe("launch folder records redaction", () => {
  it("withholds the records root from a non-granted implement turn and delivers its outcome from the folder", async () => {
    const root = makeTmp("factory-launch-redact-");
    try {
      const fake = new FakeHarness({ id: "fake" });
      const runtime = runtimeFor(fake, root);
      await runtime.store.ensureLayout();
      const findings = large(
        `FINDING-AT ${path.join(runtime.paths.recordsRoot, "prior", "outcome.yaml")}`,
      );
      fake.script((req) => {
        const match =
          /^- outcome: `([^`]+)`$/m.exec(req.prompt) ??
          /File `([^`]+)`: one YAML outcome per turn/m.exec(req.prompt);
        if (!match)
          throw new Error(`no outcome path in prompt:\n${req.prompt}`);
        fs.mkdirSync(path.dirname(match[1]!), { recursive: true });
        fs.writeFileSync(
          match[1]!,
          JSON.stringify({
            status: "done",
            summary: "delivered from the launch folder",
            concerns: [],
            forward: [],
          }),
          "utf8",
        );
        return fakeTurnResult(req);
      });
      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: {
          ...implementerVars,
          task_path: path.join(root, "tasks", "a.md"),
          worktree: root,
          findings,
        },
        expectation: "any",
        repairTurns: 0,
      });
      const wire = fake.calls[0]!.prompt;
      const folder = folderOf(wire);
      const folderOutcome =
        /^- outcome: `([^`]+)`$/m.exec(wire)?.[1] ??
        /File `([^`]+)`: one YAML outcome per turn/m.exec(wire)?.[1] ??
        "";
      expect(path.dirname(folderOutcome)).toBe(
        path.join(folder, "steps", "implement", "outcome"),
      );
      expect(result.outcome?.summary).toBe("delivered from the launch folder");
      expect(wire).not.toContain(runtime.paths.recordsRoot);
      expect(wire).toContain(folderOutcome);
      for (const content of Object.values(folderFiles(folder))) {
        expect(content).not.toContain(runtime.paths.recordsRoot);
      }
      const findingsContext = fs.readFileSync(
        path.join(folder, "steps", "implement", "context", "findings.md"),
        "utf8",
      );
      expect(findingsContext).toContain("<records root withheld>");
      const manifest = parseYaml(
        fs.readFileSync(path.join(folder, "manifest.yaml"), "utf8"),
      ) as Record<string, any>;
      expect(manifest.outcome_path).toBe(folderOutcome);
      expect(manifest.validation.outcome).toBe(folderOutcome);
      const recorded = Object.values(
        folderFiles(runtime.paths.recordsRoot),
      ).some((content) => content.includes("delivered from the launch folder"));
      expect(recorded).toBe(true);
    } finally {
      await cleanup(root);
    }
  });

  it("withholds a .records outcome path and records variable from folder and wire", async () => {
    const root = makeTmp("factory-launch-dotrecords-");
    try {
      const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
      const recordsRoot = path.join(root, ".records");
      runtime.paths.recordsRoot = recordsRoot;
      runtime.paths.recordsDir = path.join(recordsRoot, "goal");
      const identity = launchIdentityFor(runtime, {
        step: "implement",
        slug: "a",
        architect: "main",
      });
      const session = new LaunchFolderSession({
        runtime,
        identity,
        step: "implement",
        promptName: "implementer",
        outcomePath: path.join(
          runtime.paths.recordsDir,
          "00001-i1-a-implement-r1",
          "outcome.yaml",
        ),
        cwd: runtime.paths.goalCheckout,
        meta: { iteration: 1, slug: "a", round: 1 },
        library: runtime.prompts,
      });
      const recordsDir = runtime.paths.recordsDir;
      const findings = large(`FINDING AT ${recordsDir}/prior/outcome.yaml`);
      const instruction = session.render(
        `records: ${recordsDir}\n${findings}\n`,
        { records_dir: recordsDir, findings },
      );
      expect(instruction).not.toContain(recordsRoot);
      expect(instruction).not.toContain(".records");
      for (const content of Object.values(folderFiles(session.folderPath))) {
        expect(content).not.toContain(recordsRoot);
        expect(content).not.toContain(".records");
      }
      expect(
        fs.readFileSync(
          path.join(session.stepDir, "context", "findings.md"),
          "utf8",
        ),
      ).toContain("<records root withheld>");
    } finally {
      await cleanup(root);
    }
  });

  it("names the records root in the wire and launch folder for a granted digest turn", async () => {
    const root = makeTmp("factory-launch-grant-");
    try {
      const fake = new FakeHarness({ id: "fake" });
      const runtime = runtimeFor(fake, root);
      runtime.configs = {
        ...runtime.configs,
        process: { ...runtime.configs.process, recordsGrant: ["digest"] },
      };
      await runtime.store.ensureLayout();
      fake.script((req, ctx) => {
        ctx.writeOutcome({ status: "done", summary: "digest granted" });
        return fakeTurnResult(req);
      });
      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "digest", "implementer"),
        cwd: root,
        meta: { iteration: 1, step: "digest", round: 1 },
        vars: {
          ...implementerVars,
          launch_id: "prior-launch",
          goal_dir: runtime.paths.goalDir,
          records_dir: runtime.paths.recordsDir,
          transcripts_dir: runtime.paths.sessionsDir,
          digest_out_path: path.join(runtime.paths.goalDir, "digest.md"),
        },
        expectation: "any",
        repairTurns: 0,
      });
      const wire = fake.calls[0]!.prompt;
      const folder = folderOf(wire);
      expect(result.outcome?.summary).toBe("digest granted");
      expect(wire).toContain(runtime.paths.recordsRoot);
      const manifestText = folderFiles(folder)["manifest.yaml"] ?? "";
      expect(manifestText).toContain(runtime.paths.recordsRoot);
    } finally {
      await cleanup(root);
    }
  });

  it("keeps an outcome path outside the records root unchanged while still redacting the root", async () => {
    const root = makeTmp("factory-launch-outside-records-");
    try {
      const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
      const outcomePath = path.join(
        root,
        "sessions",
        "subarchitect",
        "i1-alpha.yaml",
      );
      const identity = launchIdentityFor(runtime, {
        step: "subarchitect",
        slug: "alpha",
        architect: "main",
      });
      const session = new LaunchFolderSession({
        runtime,
        identity,
        step: "subarchitect",
        promptName: "subarchitect",
        outcomePath,
        cwd: runtime.paths.goalCheckout,
        meta: { iteration: 1, slug: "alpha", round: 1 },
        library: runtime.prompts,
      });
      const recordsDir = runtime.paths.recordsDir;
      const instruction = session.render(
        `outcome: ${outcomePath}\nrecords: ${recordsDir}\n`,
        { records_dir: recordsDir },
      );
      expect(session.outcomePath).toBe(outcomePath);
      expect(instruction).toContain(outcomePath);
      expect(instruction).not.toContain(runtime.paths.recordsRoot);
      expect(instruction).toContain("<records root withheld>");
      const files = folderFiles(session.folderPath);
      for (const content of Object.values(files)) {
        expect(content).not.toContain(runtime.paths.recordsRoot);
      }
      const manifest = parseYaml(files["manifest.yaml"] ?? "") as Record<
        string,
        any
      >;
      expect(manifest.outcome_path).toBe(outcomePath);
    } finally {
      await cleanup(root);
    }
  });

  it("replaces only the literal absolute records root in agent-written text", async () => {
    const root = makeTmp("factory-launch-literal-root-");
    try {
      const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
      // Under home so the root has a `~` spelling; nothing is written there.
      const recordsRoot = path.join(os.homedir(), "literal-root", ".records");
      runtime.paths.recordsRoot = recordsRoot;
      runtime.paths.recordsDir = path.join(recordsRoot, "goal");
      const session = new LaunchFolderSession({
        runtime,
        identity: launchIdentityFor(runtime, {
          step: "implement",
          slug: "a",
          architect: "main",
        }),
        step: "implement",
        promptName: "implementer",
        outcomePath: path.join(
          runtime.paths.recordsDir,
          "00001-i1-a-implement-r1",
          "outcome.yaml",
        ),
        cwd: runtime.paths.goalCheckout,
        meta: { iteration: 1, slug: "a", round: 1 },
        library: runtime.prompts,
      });
      const otherSpellings = [
        ".records/goal/prior/outcome.yaml",
        "../.records/goal/prior/outcome.yaml",
        `~/${path.join("literal-root", ".records", "goal")}`,
      ].join("\n");
      const findings = large(`AT ${recordsRoot}/prior`);
      const instruction = session.render(
        `root: ${recordsRoot}\n${otherSpellings}\n${findings}\n`,
        { findings },
      );
      expect(instruction).toContain(
        `root: <records root withheld>\n${otherSpellings}\n`,
      );
      expect(instruction).not.toContain(recordsRoot);
      expect(
        fs.readFileSync(
          path.join(session.stepDir, "context", "findings.md"),
          "utf8",
        ),
      ).toContain("AT <records root withheld>/prior line 0 ");
      for (const content of Object.values(folderFiles(session.folderPath))) {
        expect(content).not.toContain(recordsRoot);
      }
    } finally {
      await cleanup(root);
    }
  });

  it("keeps the records root out of a repair wire whose findings name it", async () => {
    const root = makeTmp("factory-launch-repair-redact-");
    try {
      const fake = new FakeHarness({ id: "fake" });
      const runtime = runtimeFor(fake, root);
      await runtime.store.ensureLayout();
      const badPath = path.join(
        runtime.paths.recordsRoot,
        "prior",
        "outcome.yaml",
      );
      const writeOutcome = (prompt: string, content: string) => {
        const match =
          /^- outcome: `([^`]+)`$/m.exec(prompt) ??
          /File `([^`]+)`: one YAML outcome per turn/m.exec(prompt);
        if (!match) throw new Error(`no outcome path:\n${prompt}`);
        fs.mkdirSync(path.dirname(match[1]!), { recursive: true });
        fs.writeFileSync(match[1]!, content, "utf8");
      };
      const done = (summary: string) =>
        JSON.stringify({ status: "done", summary, concerns: [], forward: [] });
      fake.script((req) => {
        writeOutcome(req.prompt, done("first attempt"));
        return fakeTurnResult(req);
      });
      fake.script((req) => {
        writeOutcome(req.prompt, done("repaired from the launch folder"));
        return fakeTurnResult(req);
      });
      const result = await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: {
          ...implementerVars,
          task_path: path.join(root, "tasks", "a.md"),
          worktree: root,
        },
        expectation: "any",
        repairTurns: 1,
        outcomeSchema: outcomeSchema.superRefine((delivered, ctx) => {
          if (delivered.summary === "first attempt")
            ctx.addIssue(`invalid outcome at ${badPath}`);
        }),
      });
      expect(result.outcome?.summary).toBe("repaired from the launch folder");
      expect(fake.calls.length).toBeGreaterThan(1);
      for (const call of fake.calls) {
        expect(call.prompt).not.toContain(runtime.paths.recordsRoot);
      }
      const folders = new Set(fake.calls.map((call) => folderOf(call.prompt)));
      for (const folder of folders) {
        for (const content of Object.values(folderFiles(folder))) {
          expect(content).not.toContain(runtime.paths.recordsRoot);
        }
      }
    } finally {
      await cleanup(root);
    }
  });
});

describe("recovery of a folder-delivered outcome", () => {
  type Runtime = Awaited<ReturnType<typeof makeRuntime>>;

  /** Runs `test` on a goal whose scout already wrote its code map. */
  async function withStagedScout(
    test: (runtime: Runtime) => Promise<void>,
  ): Promise<void> {
    const { repo, goal } = setupFlowRepo({
      process: STAGED_SCOUT_INGESTION,
      classYaml: "class: bigger\n",
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      fs.writeFileSync(
        runtime.store.pathOf({ area: "goal", rel: "code-map.md" }),
        "- src — two files\n",
        "utf8",
      );
      await test(runtime);
    } finally {
      cleanupFlowRepo(repo);
    }
  }

  const startScout = (runtime: Runtime, iteration: number) =>
    runtime.store.startRecord(
      recordStart({
        iteration,
        step: "scout",
        alias: "pm",
        model: { id: "fake-pm" },
      }),
    );

  function deliverToFolder(runtime: Runtime, outcomePath: string): void {
    const session = new LaunchFolderSession({
      runtime,
      identity: launchIdentityFor(runtime, { step: "scout" }),
      step: "scout",
      promptName: "scout",
      outcomePath,
      cwd: runtime.paths.goalCheckout,
      meta: { iteration: 1, round: 1 },
      library: runtime.prompts,
    });
    expect(session.outcomePath).not.toBe(outcomePath);
    fs.mkdirSync(path.dirname(session.outcomePath), { recursive: true });
    fs.writeFileSync(
      session.outcomePath,
      "status: done\nsummary: mapped the checkout\nconcerns: []\nforward: []\n",
      "utf8",
    );
  }

  it("adopts a killed non-granted ingestion turn's folder outcome", async () => {
    await withStagedScout(async (runtime) => {
      const turn = await startScout(runtime, 1);
      deliverToFolder(runtime, turn.outcomePath);
      expect(await recoverLaunch(runtime)).toBe(1);
      const [adopted] = await runtime.store.listRecords();
      expect(adopted?.ok).toBe(true);
      expect(adopted?.stop).toEqual({ kind: "done" });
      expect(adopted?.outcome?.summary).toBe("mapped the checkout");
      expect(fs.readFileSync(turn.outcomePath, "utf8")).toContain(
        "mapped the checkout",
      );
    });
  });

  it("never adopts an earlier turn's folder outcome for a turn killed before delivering", async () => {
    await withStagedScout(async (runtime) => {
      const first = await startScout(runtime, 1);
      await startScout(runtime, 2);
      deliverToFolder(runtime, first.outcomePath);
      expect(await recoverLaunch(runtime)).toBe(2);
      const records = await runtime.store.listRecords();
      expect(records.find((record) => record.iteration === 1)?.ok).toBe(true);
      const killed = records.find((record) => record.iteration === 2);
      expect(killed?.stop).toEqual({ kind: "infra", cause: "crash" });
      expect(killed?.outcome).toBeUndefined();
    });
  });
});
