import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { resolveHarnessBinaries } from "../../src/cli/harnesses.js";
import { dispatch } from "../../src/cli/dispatch.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import type { Harness } from "../../src/harness/types.js";
import {
  loadConfigs,
  repositoryId,
  resolveGoalPaths,
} from "../../src/kernel/config.js";
import { writePriceCache } from "../../src/kernel/openrouter.js";
import { PreflightError, preflight } from "../../src/kernel/preflight.js";
import { outcomeSchemaNames } from "../../src/kernel/outcome-schemas.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import {
  runValidate,
  validRunConfig,
  withTmp,
  writeFile,
} from "../helpers/validate.js";
import { captureConsole } from "../helpers/console-capture.js";

const MISSING_ARCHITECT =
  'aliases.architect: required by boundary step "architect" but missing';

describe("factory validate --run-config", () => {
  it(
    "validates a bootstrap run config named with the flag",
    withTmp(async (root) => {
      const file = writeFile(
        root,
        "bootstrap/run/self.yaml",
        "aliases:\n  implementer: { harness: fake, model: m }\n",
      );
      const result = await runValidate(undefined, ["--run-config", file]);
      expect(result.code).toBe(1);
      expect(result.err).toContain(MISSING_ARCHITECT);
      expect(result.err).toContain(file);
    }),
  );

  it(
    "reads the harness profiles of the named repo for a run config outside it",
    withTmp(async (root) => {
      const binding = "acpx: { agent: worker, compact: true }";
      writeFile(root, "repo/.factory/harness/worker.yaml", `${binding}\n`);
      const file = writeFile(
        root,
        "elsewhere/run.yaml",
        validRunConfig().replace(`${binding}, `, ""),
      );
      const args = ["--run-config", file];
      const alone = await runValidate(undefined, args);
      expect(alone.err).toContain('"worker" is not registered');
      const repo = path.join(root, "repo");
      const named = await runValidate(undefined, ["--repo", repo, ...args]);
      expect(named.err).not.toContain('"worker" is not registered');
    }),
  );

  it(
    "uses the flag as the run layer for a repo file",
    withTmp(async (root) => {
      const runConfig = writeFile(
        root,
        "bootstrap/run/self.yaml",
        "aliases:\n  implementer: { harness: fake, model: m }\n",
      );
      const repoFile = writeFile(
        root,
        ".factory/repo.yaml",
        "baseBranch: main\n",
      );
      const result = await runValidate(repoFile, ["--run-config", runConfig]);
      expect(result.code).toBe(1);
      expect(result.err).toContain(MISSING_ARCHITECT);
      expect(result.err).toContain(runConfig);
    }),
  );
});

describe("factory validate implicit subscription semaphores", () => {
  const withSubscription = (): string =>
    validRunConfig().replace(
      "implementer: { harness: worker, model: implementer-model }",
      "implementer: { harness: worker, model: implementer-model, subscription: pool }",
    );

  async function validateWarns(file: string): Promise<{
    code: number;
    warns: string;
  }> {
    const capture = captureConsole(["warn"]);
    try {
      // --repo keeps the suite's own checkout from supplying config layers
      const result = await runValidate(file, ["--repo", path.dirname(file)]);
      expect(result.err).toBe("");
      return { code: result.code, warns: capture.text("warn") };
    } finally {
      capture.release();
    }
  }

  it(
    "lists the implicit semaphore of an undeclared subscription",
    withTmp(async (root) => {
      const file = writeFile(root, "run.yaml", withSubscription());
      const { code, warns } = await validateWarns(file);
      expect(code).toBe(0);
      expect(warns).toContain(
        'semaphores.pool: implicit max 1 for subscription "pool"',
      );
    }),
  );

  it(
    "lists no implicit semaphore when the subscription name is declared",
    withTmp(async (root) => {
      const file = writeFile(
        root,
        "run.yaml",
        `${withSubscription()}semaphores:\n  - { name: pool, max: 2 }\n`,
      );
      const { code, warns } = await validateWarns(file);
      expect(code).toBe(0);
      expect(warns).not.toContain("semaphores.pool");
    }),
  );
});

const FAKE_TABLE = {
  "fakevendor/fake-model": {
    input: 1,
    cachedInput: 0.1,
    output: 2,
    reasoning: 2,
  },
};

async function validate(
  args: string[],
  deps: Parameters<typeof dispatch>[1],
): Promise<{ code: number; out: string; err: string; warn: string }> {
  const capture = captureConsole(["log", "error", "warn"]);
  try {
    // The run file comes last; its directory as --repo keeps the suite's own
    // checkout from supplying config layers.
    const repo = path.dirname(args.at(-1)!);
    const code = await dispatch(["validate", "--repo", repo, ...args], deps);
    return {
      code,
      out: capture.text("log"),
      err: capture.text("error"),
      warn: capture.text("warn"),
    };
  } finally {
    capture.release();
  }
}

function runWithModel(model: string): string {
  return validRunConfig().replace(/model: \S+ \}/g, `model: ${model} }`);
}

function cachedSource(): { cachePath: string } {
  const cachePath = path.join(makeTmp("factory-coverage-"), "prices.json");
  writePriceCache(cachePath, FAKE_TABLE);
  return { cachePath };
}

function coldSource(fetchModels: () => Promise<unknown>): {
  cachePath: string;
  fetchModels: () => Promise<unknown>;
} {
  return {
    cachePath: path.join(makeTmp("factory-coverage-"), "prices.json"),
    fetchModels,
  };
}

describe("validate run-config model price coverage", () => {
  it(
    "fails a bare unresolvable id",
    withTmp(async (root) => {
      const file = writeFile(root, "run.yaml", runWithModel("bare-unpriced"));
      const result = await validate([file], { priceSource: cachedSource() });
      expect(result.code).toBe(1);
      expect(result.err).toContain(
        'model "bare-unpriced" has no price table entry',
      );
    }),
  );

  it(
    "passes a priced id, and a fallback tier is checked too",
    withTmp(async (root) => {
      const priced = writeFile(root, "run.yaml", runWithModel("fake-model"));
      const ok = await validate([priced], { priceSource: cachedSource() });
      expect(ok.code).toBe(0);

      const withFallback = writeFile(
        root,
        "fb/run.yaml",
        runWithModel("fake-model").replace(
          "architect: { harness: worker, model: fake-model }",
          "architect: { harness: worker, model: fake-model, fallbacks: [{ model: ghost-model }] }",
        ),
      );
      const bad = await validate([withFallback], {
        priceSource: cachedSource(),
      });
      expect(bad.code).toBe(1);
      expect(bad.err).toContain("fallbacks[0].model");
    }),
  );

  it(
    "leaves a harness's own model name to pre-flight, on that harness only",
    withTmp(async (root) => {
      const run = `${runWithModel("fake-model").replace(
        "architect: { harness: worker, model: fake-model }",
        'architect: { harness: roles, model: "@deep", fallbacks: [{ harness: worker, model: "@deep" }] }',
      )}`.replace(
        /^harnesses:\n/m,
        'harnesses:\n  roles: { acpx: { agent: roles acp, raw: true, aliases: { prefix: "@", args: [--model, "{model}"], known: { command: [roles, list] } } } }\n',
      );
      const file = writeFile(root, "run.yaml", run);
      const result = await validate([file], { priceSource: cachedSource() });
      expect(result.err).toContain("aliases.architect.fallbacks[0].model");
      expect(result.err).not.toContain("aliases.architect.model:");
    }),
  );

  it(
    "fetches once on an empty cache and uses the fetched table",
    withTmp(async (root) => {
      const file = writeFile(root, "run.yaml", runWithModel("fake-model"));
      let fetches = 0;
      const result = await validate([file], {
        priceSource: coldSource(async () => {
          fetches += 1;
          return {
            data: [
              {
                id: "fakevendor/fake-model",
                pricing: { prompt: "0.000001", completion: "0.000002" },
              },
            ],
          };
        }),
      });
      expect(result.code).toBe(0);
      expect(fetches).toBe(1);
    }),
  );

  it(
    "fails with price table unavailable when the cold fetch fails",
    withTmp(async (root) => {
      const file = writeFile(root, "run.yaml", runWithModel("fake-model"));
      const result = await validate([file], {
        priceSource: coldSource(async () => {
          throw new Error("fake network down");
        }),
      });
      expect(result.code).toBe(1);
      expect(result.err).toContain("price table unavailable");
    }),
  );

  it(
    "--offline downgrades the cold-cache failure to a warning and never fetches",
    withTmp(async (root) => {
      const file = writeFile(root, "run.yaml", runWithModel("fake-model"));
      let fetches = 0;
      const result = await validate(["--offline", file], {
        priceSource: coldSource(async () => {
          fetches += 1;
          throw new Error("fake network down");
        }),
      });
      expect(result.code).toBe(0);
      expect(fetches).toBe(0);
      expect(result.warn).toContain("model price coverage check skipped");
      expect(result.warn).toContain("--offline");
    }),
  );

  it(
    "--offline still checks against a populated cache",
    withTmp(async (root) => {
      const file = writeFile(root, "run.yaml", runWithModel("bare-unpriced"));
      const result = await validate(["--offline", file], {
        priceSource: cachedSource(),
      });
      expect(result.code).toBe(1);
      expect(result.err).toContain("bare-unpriced");
    }),
  );
});

/** A repo whose run and process layers break every non-model pre-flight class. */
const BROKEN_RUN = `worktreeRoot: .worktrees
sessions: { dir: .sessions, retention: short }
harnesses:
  agent-a:
    binary: /nonexistent/acpx
    semaphore: ghost-harness-sem
    acpx: { agent: agent-a, raw: true, compact: true }
    compaction: { enabled: true }
    options: { args: 7 }
aliases:
  implementer: { harness: agent-a, model: impl, subscription: pool, escalateTo: ghost, fallbacks: [{ model: near }, { alias: implementer }] }
  reviewer: { harness: fake, model: rev, fallbacks: [{ harness: phantom-tier, model: tier }] }
limits:
  overallSemaphore: ghost-overall-sem
  iterations: 1
portability:
  - { from: ghost, to: agent-a }
  - { from: agent-a, to: phantom }
`;

const BROKEN_PROCESS = `taskTypes:
  broken: { flow: ghost-flow, kind: development, schema: ghost-schema, group: delivery, useWhen: fixture work }
flows:
  just-implement:
    steps:
      - id: build
        prompt: implementer
        alias: implementer
        followUp: { mode: different-model, alias: reviewer }
`;

/** A records root beside the fixture, so the broken roots are only worktree/sessions. */
function brokenRecordsRoot(root: string): string {
  return path.join(path.dirname(root), `records-${path.basename(root)}`);
}

function writeBrokenFixture(root: string): void {
  writeFile(
    root,
    ".factory/repo.yaml",
    "baseBranch: main\nartifactRoot: .factory/artifacts\nsetup: []\ngates: []\n",
  );
  writeFile(
    root,
    ".factory/run.yaml",
    `records: { dir: ${JSON.stringify(brokenRecordsRoot(root))} }\n${BROKEN_RUN}`,
  );
  writeFile(root, ".factory/process.yaml", BROKEN_PROCESS);
}

/** The actual pre-flight report on a fixture that is a git repo on `main`. */
async function preflightFindings(root: string): Promise<string[]> {
  const configs = loadConfigs(root);
  const paths = resolveGoalPaths(configs, root, "demo");
  fs.mkdirSync(paths.goalDir, { recursive: true });
  const store = createFolderStore(
    paths.goalDir,
    undefined,
    configs.process.taskTypes ?? {},
  );
  await store.ensureLayout();
  const harnesses = new Map<string, Harness>([
    ["agent-a", new FakeHarness({ id: "agent-a" })],
  ]);
  try {
    await preflight({
      configs,
      paths,
      store,
      harnesses,
      binaries: resolveHarnessBinaries(configs.run.harnesses),
      baseGates: false,
    });
  } catch (err) {
    if (!(err instanceof PreflightError)) throw err;
    return err.findings.map(
      (finding) => `${finding.file}: ${finding.key}: ${finding.message}`,
    );
  }
  throw new Error("pre-flight unexpectedly passed");
}

/** Every finding the broken fixture must report, in the command's format. */
function brokenConfigFindings(root: string): string[] {
  const run = path.join(root, ".factory/run.yaml");
  const process = path.join(root, ".factory/process.yaml");
  return [
    `${run}: aliases.architect: required by boundary step "architect" but missing`,
    `${run}: aliases.digest: required by boundary step "digest" but missing`,
    `${run}: aliases.pm: required by boundary step "front" but missing`,
    `${run}: aliases.intent: required by boundary step "intent" but missing`,
    `${run}: aliases.pack-preparer: required by boundary step "packprep" but missing`,
    `${run}: aliases.plan-checker: required by boundary step "plancheck" but missing`,
    `${run}: aliases.steward: required by boundary step "steward" but missing`,
    `${run}: aliases.plan-reviewer: required by architecture reviewer but missing`,
    `${run}: aliases.implementer-b: required by flow "implement-review" step "implement" alternates but missing`,
    `${run}: aliases.qa: required by flow "implement-review" step "qa" but missing`,
    `${run}: aliases.researcher: required by flow "spike" step "implement" but missing`,
    `${run}: aliases.reviewer.harness: harness "fake" is not registered (registered: agent-a)`,
    `${run}: aliases.reviewer.fallbacks.0.harness: harness "phantom-tier" is not registered (registered: agent-a)`,
    `${run}: aliases.implementer.escalateTo: escalateTo "ghost" names no run-config alias`,
    `${run}: aliases.implementer.fallbacks.1.alias: fallback alias chain forms a cycle: implementer -> implementer`,
    `${run}: harnesses.agent-a.semaphore: no semaphore named "ghost-harness-sem" is declared in any layer`,
    `${run}: limits.overallSemaphore: no semaphore named "ghost-overall-sem" is declared in any layer`,
    `${run}: aliases.implementer.fallbacks.0.subscription: fallback changes harness or model from the alias primary, so it cannot inherit subscription "pool"; name its own subscription or set sharesPool: true`,
    `${run}: portability.0.from: harness "ghost" is not registered (registered: agent-a)`,
    `${run}: portability.1.to: harness "phantom" is not registered (registered: agent-a)`,
    `${run}: harnesses.agent-a.options.args: Invalid "args" option: expected string array, got number`,
    `${run}: harnesses.agent-a.binary: binary "/nonexistent/acpx" is not executable or not on PATH`,
    `${run}: harnesses.agent-a.acpx.agent: binary "agent-a" is not executable or not on PATH`,
    `${run}: worktreeRoot: worktreeRoot "${path.join(root, ".worktrees", repositoryId(root))}" must be outside the repository (${root})`,
    `${run}: sessions.dir: sessions.dir "${path.join(root, ".sessions")}" must be outside the repository (${root})`,
    `${process}: taskTypes.broken.flow: flow "ghost-flow" is not configured`,
    `${process}: taskTypes.broken.schema: schema "ghost-schema" is not a kernel outcome schema (${outcomeSchemaNames()})`,
    `${process}: flows.just-implement.steps.build.followUp: step "build" of flow "just-implement" declares a follow-up, but a trivial task implements in the front's session and never follows up`,
  ];
}

describe("factory validate: non-model pre-flight checks", () => {
  it(
    "reports every non-model finding of a broken config",
    withTmp(async (root) => {
      writeBrokenFixture(root);
      const paths = resolveGoalPaths(loadConfigs(root), root, "demo");
      const result = await runValidate(path.join(root, ".factory/repo.yaml"));
      expect(result.code).toBe(1);
      expect(result.out).toBe("");
      expect(result.err.split("\n").sort()).toEqual(
        brokenConfigFindings(root).sort(),
      );
      expect(fs.existsSync(paths.recordsRoot)).toBe(false);
      expect(fs.existsSync(brokenRecordsRoot(root))).toBe(false);
    }),
  );

  it("matches the launch pre-flight on the same broken config", async () => {
    const repo = createTmpRepo();
    try {
      writeBrokenFixture(repo.dir);
      const result = await runValidate(
        path.join(repo.dir, ".factory/repo.yaml"),
      );
      expect(result.code).toBe(1);
      expect((await preflightFindings(repo.dir)).sort()).toEqual(
        result.err.split("\n").sort(),
      );
    } finally {
      repo.cleanup();
    }
  });

  it(
    "probes no model or effort, so an unknown one is not its finding",
    withTmp(async (root) => {
      writeFile(root, ".factory/repo.yaml", "baseBranch: main\n");
      writeFile(
        root,
        ".factory/run.yaml",
        validRunConfig().replace(
          "architect: { harness: worker, model: architect-model }",
          "architect: { harness: worker, model: no-such-model, effort: no-such-effort }",
        ),
      );
      const result = await runValidate(path.join(root, ".factory/repo.yaml"));
      expect(result.code).toBe(0);
      expect(result.err).toBe("");
      expect(result.out).toContain(": valid");
    }),
  );
});

describe("factory validate: sandbox pre-flight", () => {
  it(
    "reports a configured sandbox whose binary is missing",
    withTmp(async (root) => {
      writeFile(root, ".factory/repo.yaml", "baseBranch: main\n");
      const runFile = writeFile(
        root,
        ".factory/run.yaml",
        `${validRunConfig()}sandbox: { binary: /nonexistent/factory-sandbox }\n`,
      );
      const result = await runValidate(path.join(root, ".factory/repo.yaml"));
      expect(result.code).toBe(1);
      expect(result.out).toBe("");
      expect(result.err.split("\n")).toContain(
        `${runFile}: sandbox.binary: sandbox binary "/nonexistent/factory-sandbox" is not executable or not on PATH`,
      );
    }),
  );
});
