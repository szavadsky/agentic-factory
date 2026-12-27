import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness } from "../../src/harness/fake/index.js";
import type { Harness } from "../../src/harness/types.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import {
  PreflightError,
  type PreflightInput,
  type PreflightResult,
  preflight,
} from "../../src/kernel/preflight.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

/** A run config head whose architect effort the fake probe lists. */
export const RUN_HEAD_NO_HIGHEST = `aliases:
  architect: { harness: fake, model: arch, effort: max }
  pm: { harness: fake, model: pm }
  digest: { harness: fake, model: digest }
  implementer: { harness: fake, model: impl }
  implementer-b: { harness: fake, model: impl-b }
  researcher: { harness: fake, model: research }
  reviewer: { harness: fake, model: rev }
  qa: { harness: fake, model: qa }
  steward: { harness: fake, model: steward }
  plan-checker: { harness: fake, model: check }
  intent: { harness: fake, model: intent }
  plan-reviewer: { harness: fake, model: plan-review }
  pack-preparer: { harness: fake, model: pack-prep }
limits: { iterations: 1 }
`;

export interface PreflightFixture {
  repo: TmpRepo;
  configs: ReturnType<typeof loadConfigs>;
  paths: ReturnType<typeof resolveGoalPaths>;
  input: PreflightInput;
}

/** Architect and implementer on different harnesses. */
export const SPLIT_HARNESSES =
  RUN_HEAD_NO_HIGHEST.replace(
    "architect: { harness: fake, model: arch, effort: max }",
    "architect: { harness: agent-x, model: arch }",
  ).replace(
    "implementer: { harness: fake, model: impl }",
    "implementer: { harness: worker, model: impl }",
  ) + "harnesses:\n  worker:\n    acpx: { agent: worker }\n";

/** The harnesses behind `SPLIT_HARNESSES`, with the worker effort ladder given. */
export function splitHarnesses(
  f: PreflightFixture,
  workerEffort: string[],
): Map<string, Harness> {
  const harnesses = new Map(f.input.harnesses);
  harnesses.set("agent-x", new FakeHarness({ id: "agent-x" }));
  harnesses.set(
    "worker",
    new FakeHarness({ id: "worker", probe: { effort: workerEffort } }),
  );
  return harnesses;
}

/**
 * A committed factory repo with a demo goal: `WORKTREE_ROOT`, `SESSIONS_DIR`
 * and `RECORDS_DIR` placeholders in the run config resolve beside the repo.
 */
export async function preflightFixture(
  runYaml = RUN_HEAD_NO_HIGHEST,
  repoYaml?: string,
  processYaml?: string,
): Promise<PreflightFixture> {
  const repo = createTmpRepo();
  const base = path.basename(repo.dir);
  const run = runYaml
    .replaceAll("WORKTREE_ROOT", `../${base}-wt`)
    .replaceAll("SESSIONS_DIR", `../${base}-sessions`)
    .replaceAll("RECORDS_DIR", `../${base}-records`);
  repo.writeFile(
    ".factory/repo.yaml",
    repoYaml ??
      "baseBranch: main\nartifactRoot: .factory/artifacts\nsetup: []\ngates: []\n",
  );
  repo.writeFile(".factory/run.yaml", run);
  if (processYaml !== undefined)
    repo.writeFile(".factory/process.yaml", processYaml);
  repo.commit("factory config");
  const configs = loadConfigs(repo.dir);
  const paths = resolveGoalPaths(configs, repo.dir, "demo");
  fs.mkdirSync(paths.goalDir, { recursive: true });
  fs.writeFileSync(path.join(paths.goalDir, "intent.md"), "# Goal\n", "utf8");
  const store = createFolderStore(
    paths.goalDir,
    undefined,
    configs.process.taskTypes ?? {},
  );
  await store.ensureLayout();
  const harness = new FakeHarness({
    id: "fake",
    probe: { effort: ["low", "high", "max"] },
  });
  const harnesses = new Map<string, Harness>([["fake", harness]]);
  return { repo, configs, paths, input: { configs, paths, store, harnesses } };
}

/** Run preflight expecting a refusal; throw when it unexpectedly passes. */
export async function preflightRefusal(
  input: PreflightInput,
): Promise<PreflightError> {
  try {
    await preflight(input);
  } catch (err) {
    expect(err).toBeInstanceOf(PreflightError);
    return err as PreflightError;
  }
  throw new Error("pre-flight unexpectedly passed");
}

/** Writes an overlay under the repo's `.factory` directory and returns its path. */
export function writeOverlay(
  repoDir: string,
  relative: string,
  text: string,
): string {
  const file = path.join(repoDir, ".factory", relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  return file;
}

/** The warnings preflight returns for a launch it lets through. */
export async function promptFindings(
  input: PreflightInput,
): Promise<NonNullable<PreflightResult["promptFindings"]>> {
  return (await preflight(input)).promptFindings ?? [];
}

export function rejectModels(id: string, excluded: string[]): FakeHarness {
  const harness = new FakeHarness({ id });
  harness.probe = async (model) => ({
    listed: !excluded.includes(model.id),
    available: [],
    effort: ["max"],
  });
  return harness;
}
