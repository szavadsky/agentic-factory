import fs from "node:fs";
import path from "node:path";
import type { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { OmpHarness } from "../../src/harness/omp/harness.js";
import type { SessionRef } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import {
  launchFolderPath,
  launchIdentityFor,
} from "../../src/kernel/agent/launch-folder.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import {
  loadPromptLibrary,
  loadPrompts,
  type PromptLibrary,
} from "../../src/kernel/prompts.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { createFakeOmp, silent } from "../harness/omp-resume-helpers.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  recordPromptRenders,
  type RenderedPrompt,
} from "./prompt-render-recorder.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { implementerVars, tierRuntime } from "./tier-fallback-helpers.js";

const tmpRoots: string[] = [];
export const IMPLEMENT_META = {
  iteration: 1,
  slug: "a",
  step: "implement",
  round: 1,
};

export function cleanupFixtureRoots(): void {
  while (tmpRoots.length > 0) {
    fs.rmSync(tmpRoots.pop()!, { recursive: true, force: true });
  }
}

function writeFixture(base: string, rel: string, text: string): void {
  const file = path.join(base, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

function overlayPrompts(
  runtime: KernelRuntime,
  repoDir: string,
  files: Record<string, string>,
): PromptLibrary {
  const promptsDir = path.join(repoDir, ".factory", "prompts");
  for (const [rel, text] of Object.entries(files)) {
    writeFixture(promptsDir, rel, text);
  }
  return loadPrompts(runtime.configs.process, repoDir, {
    run: runtime.configs.run,
    repo: runtime.configs.repo,
  });
}

export function fixtureLibrary(opts: {
  builtin: Record<string, string>;
  overrides?: Record<string, string>;
  repo?: Record<string, string>;
}): PromptLibrary {
  const root = makeTmp("template-variants-");
  tmpRoots.push(root);
  const writeAll = (sub: string, files: Record<string, string>) => {
    const dir = path.join(root, sub);
    for (const [rel, text] of Object.entries(files))
      writeFixture(dir, rel, text);
    return dir;
  };
  const builtinDir = writeAll("builtin", opts.builtin);
  const overrideDirs = opts.repo ? [writeAll("repo", opts.repo)] : [];
  return loadPromptLibrary({
    builtinDir,
    overrideDirs,
    ...(opts.overrides ? { overrides: opts.overrides } : {}),
  });
}

export function basePromptFiles(
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    "top/initial/implementer.md": "VARIANT:initial",
    "top/resumed/implementer.md": "VARIANT:resumed",
    "top/resumed-denovo/implementer.md": "VARIANT:resumed-denovo",
    "top/messages/launch-folder.md": "FOLDER:{{ launch_folder }}",
    "top/messages/cleanliness-revision.md": "CAUSE:cleanliness-revision",
    ...extra,
  };
}

export function makeSession(
  harness: string,
  id: string,
  cwd: string,
  modelId: string,
  dir?: string,
): SessionRef {
  return {
    harness,
    id,
    cwd,
    model: { id: modelId },
    lastRequestStartedAt: new Date().toISOString(),
    retentionTier: "short",
    compacted: false,
    ...(dir !== undefined ? { dir } : {}),
  };
}

export async function withTierPrompts(
  spec: Parameters<typeof tierRuntime>[0],
  extra: Record<string, string>,
  run: (t: Awaited<ReturnType<typeof tierRuntime>>) => Promise<void>,
): Promise<void> {
  const t = await tierRuntime(spec);
  t.runtime = {
    ...t.runtime,
    prompts: overlayPrompts(t.runtime, t.repo.dir, basePromptFiles(extra)),
  };
  try {
    await run(t);
  } finally {
    cleanupFlowRepo(t.repo);
  }
}

export function expectedFolder(
  runtime: KernelRuntime,
  meta: { step: string; slug?: string; architect?: string },
): string {
  return launchFolderPath(runtime.paths, launchIdentityFor(runtime, meta));
}

export async function makeHarnessRuntime(
  harnessId: string,
  model: string,
  harness: OmpHarness | AcpxHarness,
  promptFiles: Record<string, string>,
) {
  const alias = { harness: harnessId, model };
  const { repo, goal } = setupFlowRepo({
    semaphores: [{ name: "overall", max: 2 }],
    limits: { overallSemaphore: "overall", infraRetrySeconds: 3600 },
    aliases: {
      architect: alias,
      pm: alias,
      reviewer: alias,
      steward: alias,
      implementer: alias,
    },
  });
  const seed = new FakeHarness({ id: harnessId });
  const base = await makeRuntime(repo, goal, { [harnessId]: seed });
  return {
    repo,
    runtime: {
      ...base,
      harnesses: new Map([[harnessId, harness]]),
      prompts: overlayPrompts(base, repo.dir, promptFiles),
    },
  };
}

export async function runOmpScenario(
  model: string,
  sessionId: string,
  promptFiles: Record<string, string>,
  check: (info: {
    calls: string[][];
    prompts: string[];
    folder: string;
    rendered: RenderedPrompt[];
  }) => void,
): Promise<void> {
  const fake = createFakeOmp();
  const root = path.dirname(fake.binary);
  const storedDir = path.join(root, "stored-home");
  fs.mkdirSync(storedDir, { recursive: true });
  const harness = new OmpHarness({
    retention: "short",
    binary: fake.binary,
    sessionDir: path.join(root, "sessions"),
    readyTimeoutMs: 5_000,
  });
  const { repo, runtime } = await makeHarnessRuntime(
    "omp",
    model,
    harness,
    promptFiles,
  );
  try {
    const rendered: RenderedPrompt[] = [];
    const recordedRuntime = {
      ...runtime,
      prompts: recordPromptRenders(runtime.prompts, rendered),
    };
    const session = makeSession("omp", sessionId, repo.dir, model, storedDir);
    await runAgentTurn(recordedRuntime, {
      target: resolveTurn(runtime, "implementer", "implementer"),
      cwd: repo.dir,
      meta: IMPLEMENT_META,
      vars: implementerVars,
      expectation: "any",
      session,
      repairTurns: 0,
      timeouts: silent,
    });
    check({
      calls: fake.invocations().filter((argv) => argv.includes("--mode")),
      prompts: fake.prompts(),
      folder: expectedFolder(recordedRuntime, IMPLEMENT_META),
      rendered,
    });
  } finally {
    cleanupFlowRepo(repo);
    fake.cleanup();
  }
}
