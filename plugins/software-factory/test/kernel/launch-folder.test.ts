import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { hostOs } from "../../src/core/os/index.js";
import { runProcess } from "../../src/core/proc.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import {
  LaunchFolderSession,
  launchFolderPath,
  launchIdentityFor,
} from "../../src/kernel/agent/launch-folder.js";
import type { LaunchFolderMeta } from "../../src/kernel/agent/launch-folder-types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { shellQuote } from "../../src/kernel/prompts.js";
import type {
  ArchitectureFlow,
  KernelRuntime,
} from "../../src/kernel/types.js";
import { BWRAP, bwrapBase } from "../harness/sandbox-helpers.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";
import { cleanup, implementerVars, large } from "./launch-folder-helpers.js";

function folderOf(prompt: string): string {
  const match = /Prepared for this turn: `([^`]+)`/.exec(prompt);
  if (!match) throw new Error(`no launch folder in prompt:\n${prompt}`);
  return match[1]!;
}

function folderFiles(dir: string, base = dir): Record<string, string> {
  const files: Record<string, string> = {};
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      Object.assign(files, folderFiles(full, base));
    } else if (entry.isFile()) {
      files[path.relative(base, full)] = fs.readFileSync(full, "utf8");
    }
  }
  return files;
}

function sessionFor(
  runtime: KernelRuntime,
  identity: ReturnType<typeof launchIdentityFor>,
  opts: {
    step?: string;
    promptName?: string;
    outcomePath?: string;
    cwd?: string;
    meta?: LaunchFolderMeta;
    head?: string;
    library?: KernelRuntime["prompts"];
  } = {},
): LaunchFolderSession {
  const step = opts.step ?? "implement";
  return new LaunchFolderSession({
    runtime,
    identity,
    step,
    promptName: opts.promptName ?? "implementer",
    outcomePath:
      opts.outcomePath ??
      path.join(
        runtime.paths.recordsDir,
        "00001-i1-a-implement-r1",
        "outcome.yaml",
      ),
    cwd: opts.cwd ?? runtime.paths.goalCheckout,
    meta: opts.meta ?? { iteration: 1, slug: "a", round: 1, base: "base-1" },
    ...(opts.head !== undefined ? { head: opts.head } : {}),
    library: opts.library ?? runtime.prompts,
  });
}

describe("launch folder identity and path", () => {
  it("uses one folder for the architect session sequence and one per task step", async () => {
    const root = makeTmp("factory-launch-identity-");
    try {
      const fake = new FakeHarness({ id: "fake" });
      const runtime = runtimeFor(fake, root);
      const flows: ArchitectureFlow[] = [
        {
          when: ["concerns"],
          steps: [
            { id: "architect" },
            {
              id: "codereview",
              prompt: "codereview",
              alias: "architect",
              session: "architect",
            },
            { id: "pm" },
          ],
        },
      ];
      runtime.configs = {
        ...runtime.configs,
        process: {
          ...runtime.configs.process,
          architecture: {
            ...runtime.configs.process.architecture,
            flows,
          },
        },
      };
      const architect = launchIdentityFor(runtime, {
        step: "architect",
        architect: "main",
      });
      const codereview = launchIdentityFor(runtime, {
        step: "codereview",
        architect: "main",
      });
      const planreturn = launchIdentityFor(runtime, {
        step: "planreturn",
        architect: "main",
      });
      const epic = launchIdentityFor(runtime, {
        step: "subarchitect",
        architect: "epic-a",
      });
      const implement = launchIdentityFor(runtime, {
        step: "implement",
        slug: "a",
        architect: "main",
      });
      const review = launchIdentityFor(runtime, {
        step: "review",
        slug: "a",
        architect: "main",
      });
      const paths = (identity: typeof architect) =>
        launchFolderPath(runtime.paths, identity);
      expect(architect).toEqual({
        kind: "architect",
        goal: "goal",
        owner: "main",
      });
      expect(codereview).toEqual(architect);
      expect(planreturn).toEqual(architect);
      expect(paths(codereview)).toBe(paths(architect));
      expect(paths(planreturn)).toBe(paths(architect));
      expect(paths(epic)).not.toBe(paths(architect));
      expect(paths(implement)).not.toBe(paths(review));
      expect(paths(implement)).toBe(
        launchFolderPath(runtime.paths, {
          kind: "task",
          goal: "goal",
          slug: "a",
          step: "implement",
        }),
      );
      const folder = paths(architect);
      expect(folder).toBe(paths(architect));
      expect(path.basename(folder)).toHaveLength(12);
      expect(path.relative(runtime.paths.worktreeRoot, folder)).toMatch(
        /^\.folders[\\/]goal[\\/][0-9a-f]{12}$/,
      );
      expect(
        path.relative(runtime.paths.recordsRoot, folder).startsWith(".."),
      ).toBe(true);
      expect(folder.length).toBeLessThan(180);
    } finally {
      await cleanup(root);
    }
  });
});

describe("launch folder prepare", () => {
  it("writes a deterministic full content set, removes strays and rewrites current state", async () => {
    const root = makeTmp("factory-launch-prepare-");
    try {
      const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
      await runtime.store.ensureLayout();
      const identity = launchIdentityFor(runtime, {
        step: "implement",
        slug: "a",
        architect: "main",
      });
      const findings = large("FINDINGS");
      const dependencyFindings = large("DEPFINDINGS");
      const values: Record<string, unknown> = {
        task_path: "/g/tasks/a.md",
        plan_path: "/g/plan.md",
        pack_path: "/g/pack.md",
        intent_path: "/g/intent.md",
        worktree: "/wt/a",
        base_hash: "base-1",
        head_hash: "head-1",
        findings,
        dep_findings: dependencyFindings,
      };
      const rawPrompt = `Task work.\n${findings}\n${dependencyFindings}\n`;
      const outcomePath = path.join(
        runtime.paths.recordsDir,
        "00001-i1-a-implement-r1",
        "outcome.yaml",
      );
      const first = sessionFor(runtime, identity, { outcomePath });
      const instruction = first.render(rawPrompt, values);
      const folder = first.folderPath;
      expect(instruction).toContain(folder);
      expect(instruction).not.toContain(findings);
      expect(instruction).not.toContain(dependencyFindings);
      expect(instruction).toContain(
        path.join(folder, "steps", "implement", "context", "findings.md"),
      );
      expect(
        fs.existsSync(path.join(folder, "steps", "implement", "validate.ts")),
      ).toBe(true);
      const manifest = parseYaml(
        fs.readFileSync(first.manifestPath, "utf8"),
      ) as Record<string, any>;
      expect(manifest.goal).toMatchObject({
        name: "goal",
        dir: runtime.paths.goalDir,
        checkout: runtime.paths.goalCheckout,
        intent: "/g/intent.md",
      });
      expect(manifest.task).toMatchObject({ slug: "a", path: "/g/tasks/a.md" });
      expect(manifest.plan).toMatchObject({ path: "/g/plan.md" });
      expect(manifest.pack).toMatchObject({ path: "/g/pack.md" });
      expect(manifest.worktrees).toMatchObject({
        cwd: runtime.paths.goalCheckout,
        worktree: "/wt/a",
        checkout: runtime.paths.goalCheckout,
      });
      expect(manifest.commits).toEqual({ base: "base-1", head: "head-1" });
      expect(String(manifest.validation.command)).toContain("validate.ts");
      expect(manifest.validation.outcome).toBe(outcomePath);
      expect(Object.keys(manifest.files)).toEqual([
        "context/dep_findings.md",
        "context/findings.md",
      ]);
      const before = folderFiles(folder);
      const contextDir = path.join(folder, "steps", "implement", "context");
      fs.writeFileSync(path.join(contextDir, "stray.md"), "stale\n");
      fs.writeFileSync(
        path.join(folder, "steps", "implement", "stray.txt"),
        "stale\n",
      );
      const second = sessionFor(runtime, identity, { outcomePath });
      second.render(rawPrompt, values);
      const after = folderFiles(folder);
      expect(after).toEqual(before);
      expect(Object.keys(after).some((name) => name.includes("stray"))).toBe(
        false,
      );

      const changed = {
        ...values,
        head_hash: "head-2",
        findings: large("NEWFINDINGS"),
      };
      const third = sessionFor(runtime, identity, { outcomePath });
      third.render(`Changed.\n${changed.findings}\n`, changed);
      const updated = folderFiles(folder);
      expect(
        updated[path.join("steps", "implement", "context", "findings.md")],
      ).toBe(changed.findings);
      expect(fs.existsSync(path.join(contextDir, "dep_findings.md"))).toBe(
        false,
      );
      const nextManifest = parseYaml(
        fs.readFileSync(third.manifestPath, "utf8"),
      ) as Record<string, any>;
      expect(nextManifest.commits).toEqual({ base: "base-1", head: "head-2" });
      expect(nextManifest.files).toEqual({
        "context/findings.md": {
          path: "steps/implement/context/findings.md",
          bytes: Buffer.byteLength(changed.findings, "utf8"),
        },
      });
    } finally {
      await cleanup(root);
    }
  });

  it("fails loudly on a concurrent prepare and takes over a dead holder's lock", async () => {
    const root = makeTmp("factory-launch-lock-");
    try {
      const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
      const identity = launchIdentityFor(runtime, {
        step: "implement",
        slug: "a",
        architect: "main",
      });
      const folder = launchFolderPath(runtime.paths, identity);
      fs.mkdirSync(folder, { recursive: true });
      const lockPath = path.join(folder, ".prepare.lock");
      const values = { findings: large("LOCKFIND") };
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          host: os.hostname(),
          token: "held-by-test",
        }),
        "utf8",
      );
      expect(() =>
        sessionFor(runtime, identity).render(values.findings!, values),
      ).toThrow(/already in progress/);
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: 999_999_999,
          host: os.hostname(),
          token: "dead-holder",
        }),
        "utf8",
      );
      const instruction = sessionFor(runtime, identity).render(
        values.findings!,
        values,
      );
      expect(instruction).toContain(folder);
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      await cleanup(root);
    }
  });

  it("keeps the same folder path and current references across a crash-resume commit", async () => {
    const repo = createTmpRepo();
    const worktrees = makeTmp("factory-launch-worktrees-");
    try {
      const root = repo.dir;
      const base = repo.git(["rev-parse", "HEAD"]).stdout.trim();
      const firstFake = new FakeHarness({ id: "fake" });
      const firstRuntime = runtimeFor(firstFake, root);
      firstRuntime.paths.worktreeRoot = worktrees;
      await firstRuntime.store.ensureLayout();
      firstFake.script((req) =>
        fakeTurnResult(req, { stop: { kind: "cancelled" } }),
      );
      await runAgentTurn(firstRuntime, {
        target: resolveTurn(firstRuntime, "implementer", "implementer"),
        cwd: root,
        meta: {
          iteration: 1,
          slug: "a",
          step: "implement",
          round: 1,
          base,
        },
        vars: {
          ...implementerVars,
          task_path: path.join(root, "tasks", "a.md"),
          worktree: root,
          findings: "OLD-FINDING",
        },
        expectation: "any",
        repairTurns: 0,
      });
      const firstPrompt = firstFake.calls[0]!.prompt;
      const folder = folderOf(firstPrompt);
      expect(firstFake.calls[0]!.addDirs).toContain(folder);
      expect(firstFake.calls[0]!.records).toEqual({
        root: firstRuntime.paths.recordsRoot,
        grant: false,
      });
      const manifestPath = path.join(folder, "manifest.yaml");
      const before = parseYaml(fs.readFileSync(manifestPath, "utf8")) as Record<
        string,
        any
      >;
      expect(before.commits).toEqual({ base, head: base });
      repo.writeFile("crash-resume.txt", "committed work\n");
      repo.commit("factory: crash-resume commit");
      const head = repo.git(["rev-parse", "HEAD"]).stdout.trim();
      expect(head).not.toBe(base);

      const secondFake = new FakeHarness({ id: "fake" });
      const secondRuntime = runtimeFor(secondFake, root);
      secondRuntime.paths.worktreeRoot = worktrees;
      await secondRuntime.store.ensureLayout();
      secondFake.script((req, ctx) => {
        ctx.writeOutcome({ status: "done", summary: "resumed" });
        return fakeTurnResult(req);
      });
      await runAgentTurn(secondRuntime, {
        target: resolveTurn(secondRuntime, "implementer", "implementer"),
        cwd: root,
        meta: {
          iteration: 1,
          slug: "a",
          step: "implement",
          round: 2,
          base,
        },
        vars: {
          ...implementerVars,
          task_path: path.join(root, "tasks", "a.md"),
          worktree: root,
          findings: "CURRENT-FINDING",
        },
        expectation: "any",
        repairTurns: 0,
      });
      const secondPrompt = secondFake.calls[0]!.prompt;
      expect(folderOf(secondPrompt)).toBe(folder);
      expect(secondFake.calls[0]!.addDirs).toContain(folder);
      const current = parseYaml(
        fs.readFileSync(manifestPath, "utf8"),
      ) as Record<string, any>;
      expect(current.commits).toEqual({ base, head });
      expect(
        fs.readFileSync(
          path.join(folder, "steps", "implement", "context", "findings.md"),
          "utf8",
        ),
      ).toBe("CURRENT-FINDING");
      const maps = [
        ...Object.keys(folderFiles(path.join(root, ".folders"))),
        ...Object.keys(folderFiles(path.join(root, "goal", "records"))),
      ].filter((file) => path.basename(file).startsWith("context-map-"));
      expect(maps).toEqual([]);
    } finally {
      repo.cleanup();
      await cleanup(worktrees);
    }
  });
});

describe("launch folder sandbox grant", () => {
  it.skipIf(!BWRAP)(
    "lets the sandbox read and write the folder and not the kernel records",
    async () => {
      const root = makeTmp("factory-launch-sandbox-");
      try {
        const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
        const identity = launchIdentityFor(runtime, {
          step: "implement",
          slug: "a",
          architect: "main",
        });
        const session = sessionFor(runtime, identity, {
          cwd: root,
          outcomePath: path.join(root, "outcome.yaml"),
        });
        const findings = large("SANDBOX");
        session.render(findings, { findings });
        const recordsRoot = path.join(root, "records");
        fs.mkdirSync(recordsRoot, { recursive: true });
        const sessions = path.join(root, "sessions");
        fs.mkdirSync(sessions, { recursive: true });
        const sandbox = hostOs().turnSandbox(bwrapBase(), {
          cwd: root,
          outcomeDir: "",
          sessionDir: sessions,
          extraRw: [session.folderPath],
          records: { root: recordsRoot, grant: false },
        });
        const folderProbe = path.join(session.folderPath, "probe.txt");
        const recordsProbe = path.join(recordsRoot, "probe.txt");
        const result = await runProcess({
          cmd: [
            `cat ${shellQuote(session.manifestPath)}`,
            `printf folder-ok > ${shellQuote(folderProbe)}`,
            `printf bad > ${shellQuote(recordsProbe)}`,
          ].join(" && "),
          cwd: root,
          sandbox,
          env: { LC_ALL: "C" },
        });
        expect(result.stdout).toContain("version: 1");
        expect(fs.readFileSync(folderProbe, "utf8")).toBe("folder-ok");
        expect(fs.existsSync(recordsProbe)).toBe(false);
        expect(result.code).not.toBe(0);
      } finally {
        await cleanup(root);
      }
    },
  );
});
