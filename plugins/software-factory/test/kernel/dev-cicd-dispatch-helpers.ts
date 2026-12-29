import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import {
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { waveEnd } from "../../src/kernel/dispatch-end.js";
import type { DispatchState } from "../../src/kernel/dispatch-types.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { task } from "./helpers.js";
import type { setupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

export { deferred } from "./helpers.js";

export function setDevPipeline(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  commands: string | string[],
  opts: { commit?: boolean } = {},
): void {
  const repoYamlPath = path.join(repo.dir, ".factory", "repo.yaml");
  const current = yaml.parse(fs.readFileSync(repoYamlPath, "utf8")) as Record<
    string,
    unknown
  >;
  current.devPipeline = commands;
  repo.writeFile(".factory/repo.yaml", yaml.stringify(current));
  if (opts.commit !== false) repo.commit("configure devPipeline");
}

export function writePipelineScript(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  scriptBody: string,
  opts: { commit?: boolean } = {},
): string {
  const scriptPath = path.join(repo.dir, ".factory", "run-dev-pipeline.sh");
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env bash\nset -euo pipefail\n${scriptBody}\n`,
    { mode: 0o755 },
  );
  if (opts.commit !== false) repo.commit("add dev pipeline script");
  return `bash ${JSON.stringify(scriptPath)}`;
}

export async function seedCommittedTask(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  runtime: KernelRuntime,
  slug: string,
): Promise<{ commit: string; tree: string }> {
  const wt = await ensureTaskWorktree(runtime, task(slug));
  if (wt.error) throw new Error(wt.error);
  fs.writeFileSync(path.join(wt.path, `${slug}.txt`), `${slug}\n`, "utf8");
  repo.git(["add", "-A"], { cwd: wt.path });
  repo.git(["commit", "-m", `${slug} work`], { cwd: wt.path });
  return {
    commit: repo.git(["rev-parse", "HEAD"], { cwd: wt.path }).stdout.trim(),
    tree: repo
      .git(["rev-parse", "HEAD^{tree}"], { cwd: wt.path })
      .stdout.trim(),
  };
}

export async function seedConcernRaise(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  runtime: KernelRuntime,
  slug: string,
  cicdConcern: { kind: "failing" | "flaky" | "too-slow"; summary: string },
): Promise<void> {
  const { commit, tree } = await seedCommittedTask(repo, runtime, slug);
  await runtime.store.appendRecord(
    {
      iteration: 1,
      slug,
      step: "implement",
      round: 1,
      actor: "agent",
      alias: "implementer",
      model: { id: "fake" },
    },
    {
      stop: { kind: "done" },
      commit,
      tree,
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: `CI ${cicdConcern.kind}`,
        cicdConcern,
      }),
    },
  );
}

export function handleStandardTaskStep(
  req: Parameters<FakeTurnHandler>[0],
  ctx: Parameters<FakeTurnHandler>[1],
  slug: string,
  step: string,
): ReturnType<typeof fakeTurnResult> {
  if (step === "implement") {
    fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), `${slug}\n`, "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: `${slug} implemented`,
        changeSummary: `add ${slug}.txt`,
      }),
    );
  } else if (step === "qa") {
    ctx.writeOutcome(
      outcome({
        summary: `${slug} qa`,
        qa: { verdict: "accept", findings: [] },
        ending: { ending: "integrate" },
      }),
    );
  } else if (step === "review" || step === "adjudicate") {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: `${slug} approved`,
        verdict: "approve",
        changeSummary: `add ${slug}.txt`,
      }),
    );
  } else {
    ctx.writeOutcome(outcome({ summary: `${step} done` }));
  }
  return fakeTurnResult(req);
}

/** A focused tests runner that logs cwd, argv and the report path per call and exits by plan. */
export function writeFocusedRunner(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  opts: { log: string; counter: string; mode: "green" | "red-first" | "red" },
): void {
  const exit =
    opts.mode === "red"
      ? "1"
      : opts.mode === "red-first"
        ? "runs === 0 ? 1 : 0"
        : "0";
  repo.writeFile(
    "scripts/run-tests.ts",
    [
      'import fs from "node:fs";',
      `const counter = ${JSON.stringify(opts.counter)};`,
      `const log = ${JSON.stringify(opts.log)};`,
      'const runs = fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;',
      "fs.writeFileSync(counter, String(runs + 1));",
      'fs.appendFileSync(log, process.cwd() + "|" + process.argv.slice(2).join(",") + "|" + (process.env.FACTORY_JUNIT_PATH ?? "") + "\\n");',
      `process.exit(${exit});`,
    ].join("\n"),
  );
  repo.commit("add focused tests runner");
}

/** One wave end with nothing running: the loop's "no candidate started" call. */
export async function endWave(runtime: KernelRuntime, state: DispatchState) {
  return waveEnd(
    state,
    derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    ),
    0,
    new Set(),
  );
}
