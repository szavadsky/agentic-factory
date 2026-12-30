import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  type FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { DEFAULT_RUN_YAML } from "./e2e-helpers.js";
import { scriptKernelRoleFallbacks } from "./fake-defaults.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

export interface LaunchShapeCase {
  label: string;
  kind: "workspace" | "repo";
  backend: "repo-xml";
  gitUmbrella?: boolean;
}

export const LAUNCH_CASES: readonly LaunchShapeCase[] = [
  { label: "workspace repo-xml", kind: "workspace", backend: "repo-xml" },
  {
    label: "git umbrella workspace repo-xml",
    kind: "workspace",
    backend: "repo-xml",
    gitUmbrella: true,
  },
  { label: "manifest repo repo-xml", kind: "repo", backend: "repo-xml" },
];

export interface WorkspaceFixture {
  baseDir: string;
  launchDir: string;
  umbrella?: TmpRepo;
  app: TmpRepo;
  lib: TmpRepo;
  sessionsDir: string;
  worktreeBase: string;
}

export function writeLayoutFiles(
  targetDir: string,
  layoutRel: string,
  _backend: "repo-xml",
  _kind: "workspace" | "repo",
  repoNames: readonly string[],
): void {
  const full = path.join(targetDir, layoutRel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const projects = repoNames
    .map((name) => `  <project name="${name}" path="${name}" />`)
    .join("\n");
  fs.writeFileSync(
    full,
    `<?xml version="1.0" encoding="UTF-8"?>\n<manifest>\n  <default revision="main" />\n${projects}\n</manifest>\n`,
    "utf8",
  );
}

export function buildWorkspaceFixture(spec: LaunchShapeCase): WorkspaceFixture {
  const baseDir = makeTmp(`factory-ws-launch-${spec.kind}-${spec.backend}-`);
  const wsDir = path.join(baseDir, "ws");
  let umbrella: TmpRepo | undefined;
  if (spec.gitUmbrella) {
    umbrella = createTmpRepo({ dir: wsDir });
  } else {
    fs.mkdirSync(wsDir, { recursive: true });
  }
  const app = createTmpRepo({ dir: path.join(wsDir, "app") });
  const lib = createTmpRepo({ dir: path.join(wsDir, "lib") });
  const launchDir = spec.kind === "workspace" ? wsDir : app.dir;
  const layoutRel =
    spec.kind === "workspace" ? ".factory/repos.xml" : "repos.xml";
  const sessionsDir = path.join(baseDir, "sessions");
  const worktreeBase = path.join(baseDir, "wt");

  fs.mkdirSync(path.join(launchDir, ".factory"), { recursive: true });
  fs.writeFileSync(
    path.join(launchDir, ".factory/rules.md"),
    "# Workspace Rules\nKeep workspace launch rules active.\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(launchDir, ".factory/process.yaml"),
    "reminders: 2\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(launchDir, ".factory/repo.yaml"),
    yaml.stringify({
      baseBranch: "main",
      artifactRoot: ".factory/artifacts",
      gitBackEnd: { name: spec.backend, layout: layoutRel },
      codingRules: ".factory/rules.md",
      setup: [],
      gates: [{ id: "ok", command: "true" }],
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(launchDir, ".factory/run.yaml"),
    `${DEFAULT_RUN_YAML.replace("iterations: 1", "iterations: 2")}worktreeRoot: ${JSON.stringify(worktreeBase)}\nsessions:\n  dir: ${JSON.stringify(sessionsDir)}\n  keepRuns: 1\n  retention: short\n`,
    "utf8",
  );
  writeLayoutFiles(launchDir, layoutRel, spec.backend, spec.kind, [
    "app",
    "lib",
  ]);
  if (spec.kind === "repo") {
    app.commit("factory config and layout");
  } else if (umbrella) {
    umbrella.writeFile(".gitignore", "app/\nlib/\n");
    umbrella.commit("factory workspace config and layout");
  }
  return {
    baseDir,
    launchDir,
    ...(umbrella ? { umbrella } : {}),
    app,
    lib,
    sessionsDir,
    worktreeBase,
  };
}

export function cleanupWorkspaceFixture(fixture: WorkspaceFixture): void {
  cleanupFlowRepo(fixture.app);
  cleanupFlowRepo(fixture.lib);
  if (fixture.umbrella) cleanupFlowRepo(fixture.umbrella);
  removeTreeSync(fixture.baseDir);
}

export function scriptTwoRepoGoal(
  harness: FakeHarness,
  fixture: WorkspaceFixture,
  goalDir: string,
  promptsSeen: string[],
): void {
  scriptKernelRoleFallbacks(harness);
  let architectCalls = 0;
  harness.script(
    (req, ctx) => {
      promptsSeen.push(promptWithFolder(req));
      const { step } = fakeTurnIdentity(req);
      if (step === "architect") {
        architectCalls += 1;
        if (architectCalls === 1) {
          fs.writeFileSync(
            path.join(goalDir, "plan.md"),
            "# Plan\n\n- alpha — Change both repos.\n",
            "utf8",
          );
          fs.writeFileSync(
            path.join(goalDir, "delivery-status.md"),
            "- Alpha — planned: `alpha`\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({ summary: "planned alpha", decision: "continue" }),
          );
        } else {
          fs.writeFileSync(
            path.join(goalDir, "delivery-status.md"),
            "- Alpha — satisfied: alpha\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({ summary: "goal complete", decision: "done" }),
          );
        }
        return fakeTurnResult(req);
      }
      if (step === "pm") {
        fs.mkdirSync(path.join(goalDir, "tasks"), { recursive: true });
        fs.writeFileSync(
          path.join(goalDir, "tasks/alpha.md"),
          [
            "---",
            "slug: alpha",
            "title: Alpha change",
            "kind: development",
            "flow: implement-review",
            "deps: []",
            "scope: [alpha.txt]",
            "source: plan / alpha",
            "---",
            "",
            "Write alpha.txt in both repos.",
            "",
          ].join("\n"),
          "utf8",
        );
        ctx.writeOutcome(outcome({ summary: "derived alpha" }));
        return fakeTurnResult(req);
      }
      if (step === "implement") {
        const combined = path.dirname(req.cwd);
        const children = fs
          .readdirSync(combined, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => path.join(combined, d.name));
        expect(children).toHaveLength(2);
        for (const dir of children) {
          fs.writeFileSync(
            path.join(dir, "alpha.txt"),
            `from ${path.basename(dir)}\n`,
          );
          fixture.app.git(["add", "alpha.txt"], { cwd: dir });
          fixture.app.git(["commit", "-m", "alpha work"], { cwd: dir });
        }
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "implemented alpha in both repos",
            changeSummary: "add alpha.txt in both repos",
          }),
        );
        return fakeTurnResult(req);
      }
      if (step === "review") {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "approved",
            verdict: "approve",
            changeSummary: "add alpha.txt in both repos",
          }),
        );
        return fakeTurnResult(req);
      }
      ctx.writeOutcome(outcome({ summary: "ok" }));
      return fakeTurnResult(req);
    },
    {
      when: (req) => {
        const step = fakeTurnIdentity(req).step;
        return (
          step === "architect" ||
          step === "pm" ||
          step === "implement" ||
          step === "review"
        );
      },
      fallback: true,
    },
  );
}

export async function captureConsoleLog<T>(
  fn: () => Promise<T>,
): Promise<{ value: T; logs: string }> {
  const original = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    return { value: await fn(), logs: lines.join("\n") };
  } finally {
    console.log = original;
  }
}
