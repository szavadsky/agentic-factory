import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";
import { OPTIONS } from "../../src/cli/dispatch/options.js";
import { COMMANDS } from "../../src/cli/dispatch/spec.js";
import {
  COMMAND_NAMES,
  dispatch,
  parseCliArgs,
} from "../../src/cli/dispatch.js";
import {
  acquireRunLock,
  getRunLockPath,
  isRunLockFree,
  resolveRuntimeDir,
} from "../../src/cli/lock.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { testPriceSource } from "../helpers/price-source.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

function conflictingBaseRepo(): TmpRepo {
  const repo = createTmpRepo();
  const base = path.basename(repo.dir);
  repo.writeFile(
    ".factory/repo.yaml",
    yaml.stringify({ baseBranch: "main", artifactRoot: ".factory/artifacts" }),
  );
  repo.writeFile(
    ".factory/run.yaml",
    [
      "aliases:",
      "  architect: { harness: fake, model: fake-architect }",
      "  pm: { harness: fake, model: fake-pm }",
      "  digest: { harness: fake, model: fake-digest }",
      "  implementer: { harness: fake, model: fake-impl }",
      "  implementer-b: { harness: fake, model: fake-impl-b }",
      "  researcher: { harness: fake, model: fake-research }",
      "  reviewer: { harness: fake, model: fake-review }",
      "  qa: { harness: fake, model: fake-qa }",
      "  steward: { harness: fake, model: fake-steward }",
      "  plan-checker: { harness: fake, model: fake-check }",
      "  intent: { harness: fake, model: fake-intent }",
      "  plan-reviewer: { harness: fake, model: fake-plan-review }",
      "  pack-preparer: { harness: fake, model: fake-pack-prep }",
      "limits: { iterations: 1 }",
      `worktreeRoot: ../${base}-wt`,
      `sessions: { dir: ../${base}-sessions, keepRuns: 1, retention: short }`,
      "",
    ].join("\n"),
  );
  repo.commit("factory config");

  // The integration branch and base diverge on the same file.
  repo.git(["checkout", "-b", "factory/demo"]);
  repo.writeFile("shared.txt", "integration\n");
  repo.commit("factory: merge task");
  repo.git(["checkout", "main"]);
  repo.writeFile("shared.txt", "base\n");
  repo.commit("base edit");

  const goalDir = path.join(repo.dir, ".factory/artifacts", "demo");
  fs.mkdirSync(goalDir, { recursive: true });
  fs.writeFileSync(
    path.join(goalDir, "intent.md"),
    "# Goal\n\nTest goal.\n",
    "utf8",
  );
  return repo;
}

describe("CLI dispatch", () => {
  registerCliDispatchPart1();
  registerCliDispatchPart2();
});

function registerCliDispatchPart1(): void {
  it("parses global flags and the positional command", () => {
    expect(
      parseCliArgs([
        "run",
        "--repo",
        "/tmp/x",
        "--iterations=2",
        "--goal",
        "g",
      ]),
    ).toEqual({
      command: "run",
      repo: "/tmp/x",
      goal: "g",
      iterations: 2,
      runConfig: undefined,
      help: false,
      version: false,
    });
    expect(parseCliArgs(["--help"]).help).toBe(true);
    expect(parseCliArgs(["-v"]).version).toBe(true);
    expect(parseCliArgs(["schemas", "--out=/tmp/editor"]).out).toBe(
      "/tmp/editor",
    );
  });

  it("documents the run command in help", async () => {
    const original = console.log;
    const lines: string[] = [];
    console.log = (msg: string) => lines.push(msg);
    try {
      expect(await dispatch(["run", "--help"])).toBe(0);
      expect(lines.join("\n")).toContain(
        "factory run --repo <path> --goal <name>",
      );
      expect(lines.join("\n")).toContain("missing or red pin");
      expect(lines.join("\n")).toContain("prompt-contract preflight findings");
    } finally {
      console.log = original;
    }
  });

  it("generates each command's help from its definitions", async () => {
    const cases: Array<[string, string[]]> = [
      ["init", ["--repo <path>", "--goal <name>", "[--intent <file>]"]],
      [
        "run",
        [
          "[--iterations N]",
          "[--run-config <path>]",
          "[--pin-gate-override <reason>]",
        ],
      ],
      ["status", ["[--json]"]],
      ["steer", ["<file | ->"]],
      [
        "validate",
        [
          "[--repo <path>]",
          "[--step <id>]",
          "[--run-config <file>]",
          "[<file>]",
        ],
      ],
      ["schemas", ["--out <dir>"]],
      ["prompts", ["--dry-run", "[--out <dir>]"]],
    ];
    for (const [command, expected] of cases) {
      const original = console.log;
      const lines: string[] = [];
      console.log = (msg: string) => lines.push(msg);
      try {
        expect(await dispatch([command, "--help"])).toBe(0);
      } finally {
        console.log = original;
      }
      const help = lines.join("\n");
      expect(help).toContain(`factory ${command}`);
      for (const text of expected) expect(help).toContain(text);
    }
  });

  it("derives every help page from the command and option definitions", async () => {
    const original = console.log;
    const lines: string[] = [];
    console.log = (...args: unknown[]) =>
      lines.push(args.map(String).join(" "));
    try {
      expect(await dispatch([])).toBe(0);
      const [commandList, optionList] = lines.join("\n").split("\nOptions:\n");
      for (const command of COMMANDS) {
        expect(commandList).toContain(command.name);
        expect(commandList).toContain(command.summary);
      }
      for (const option of OPTIONS.filter((candidate) => candidate.global)) {
        expect(optionList).toContain(option.flag);
        expect(optionList).toContain(option.description);
      }
      for (const option of OPTIONS.filter((candidate) => !candidate.global)) {
        expect(optionList).not.toContain(option.flag);
      }

      for (const command of COMMANDS) {
        lines.length = 0;
        expect(await dispatch([command.name, "--help"])).toBe(0);
        const page = lines.join("\n");
        expect(page).toContain(`factory ${command.name}`);
        for (const { option } of command.options) {
          expect(page).toContain(option.flag);
          expect(page).toContain(option.description);
        }
      }
    } finally {
      console.log = original;
    }
  });

  it("keeps command handlers and spec command names in sync", () => {
    expect([...COMMAND_NAMES].sort()).toEqual(
      COMMANDS.map((command) => command.name).sort(),
    );
  });

  it("keeps an unknown command an error under --help", async () => {
    const originalLog = console.log;
    const originalErr = console.error;
    const errors: string[] = [];
    console.log = () => {};
    console.error = (msg: string) => errors.push(msg);
    try {
      expect(await dispatch(["nope", "--help"])).toBe(1);
      expect(errors.join("\n")).toContain('unknown command "nope"');
    } finally {
      console.log = originalLog;
      console.error = originalErr;
    }
  });

  it("prints help when called without a command", async () => {
    const original = console.log;
    const lines: string[] = [];
    console.log = (msg: string) => lines.push(msg);
    try {
      expect(await dispatch([])).toBe(0);
      expect(lines.join("\n")).toContain("software-factory");
    } finally {
      console.log = original;
    }
  });
}

/** Asserts each name is refused as an unknown command, not misparsed. */
async function expectUnknownCommands(names: string[]): Promise<void> {
  const originalErr = console.error;
  const originalLog = console.log;
  console.log = () => {};
  try {
    for (const name of names) {
      const errors: string[] = [];
      console.error = (msg: string) => errors.push(msg);
      expect(await dispatch([name])).toBe(1);
      expect(errors.join("\n")).toContain(`unknown command "${name}"`);
    }
  } finally {
    console.error = originalErr;
    console.log = originalLog;
  }
}

function registerCliDispatchPart2(): void {
  it("rejects unknown commands", () => expectUnknownCommands(["nope"]));

  it("rejects the removed commands as unknown", () =>
    expectUnknownCommands(["benchmark"]));

  it("rejects the removed --alias option as unknown", async () => {
    const originalErr = console.error;
    const errors: string[] = [];
    console.error = (msg: string) => errors.push(msg);
    try {
      expect(await dispatch(["status", "--alias", "ghost"])).toBe(1);
      expect(errors.join("\n")).toContain('unknown option "--alias"');
    } finally {
      console.error = originalErr;
    }
  });

  it("prints the launch cause when a base follow stops the run", async () => {
    const repo = conflictingBaseRepo();
    try {
      const originalLog = console.log;
      const originalWarn = console.warn;
      const lines: string[] = [];
      console.log = (...args: unknown[]) =>
        lines.push(args.map(String).join(" "));
      console.warn = () => {};
      let code: number;
      try {
        code = await dispatch(["run", "--repo", repo.dir, "--goal", "demo"], {
          harnesses: { fake: new FakeHarness({ id: "fake" }) },
          priceSource: testPriceSource(repo.dir),
        });
      } finally {
        console.log = originalLog;
        console.warn = originalWarn;
      }
      expect(code!).toBe(1);
      expect(lines.join("\n")).toContain("stop=infra");
      expect(lines.join("\n")).toContain('cause: base "main" conflicts');
      expect(lines.join("\n")).toContain("shared.txt");
    } finally {
      repo.cleanup();
    }
  }, 60_000);
}

/** The per-test temp repo the run-lock registrations share. */
interface RunLockRepo {
  repo: string;
}

describe("Run lock", () => {
  const state: RunLockRepo = { repo: "" };

  beforeEach(() => {
    state.repo = makeTmp("factory-lock-");
  });

  afterEach(() => {
    fs.rmSync(state.repo, { recursive: true, force: true });
  });

  registerRunLockResolvePart1(state);
  registerRunLockExclusivePart2(state);
});

function registerRunLockResolvePart1(state: RunLockRepo): void {
  it("resolves the runtime directory outside the checkout", () => {
    const runtimeDir = resolveRuntimeDir(state.repo, "../wt-test");
    expect(runtimeDir).toBe(
      path.resolve(state.repo, "../wt-test", ".factory-runtime"),
    );
  });

  it("defaults the worktree root to a sibling named for the repository", () => {
    const runtimeDir = resolveRuntimeDir(state.repo);
    expect(runtimeDir).toBe(
      path.join(
        path.dirname(state.repo),
        `wt-${path.basename(state.repo)}`,
        ".factory-runtime",
      ),
    );
    expect(runtimeDir.startsWith(state.repo + path.sep)).toBe(false);
  });

  it("relocates a worktree root inside the checkout beside it", () => {
    const runtimeDir = resolveRuntimeDir(
      state.repo,
      path.join(state.repo, "inside"),
    );
    expect(runtimeDir).toBe(
      path.join(
        path.dirname(state.repo),
        `wt-${path.basename(state.repo)}`,
        ".factory-runtime",
      ),
    );
    expect(runtimeDir.startsWith(state.repo + path.sep)).toBe(false);
  });
}

function registerRunLockExclusivePart2(state: RunLockRepo): void {
  it("is exclusive while held and free after release", () => {
    const task = "t1";
    const runtimeDir = path.join(state.repo, "rt");
    const lockPath = getRunLockPath(state.repo, task, { runtimeDir });
    expect(isRunLockFree(state.repo, task, { runtimeDir }).free).toBe(true);

    const handle = acquireRunLock(state.repo, task, { runtimeDir });
    expect(handle).not.toBeNull();
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(isRunLockFree(state.repo, task, { runtimeDir }).free).toBe(false);
    expect(acquireRunLock(state.repo, task, { runtimeDir })).toBeNull();

    handle!.release();
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(isRunLockFree(state.repo, task, { runtimeDir }).free).toBe(true);
  });

  it("takes over a stale lock from a dead pid on this host", () => {
    const runtimeDir = path.join(state.repo, "rt");
    const lockPath = getRunLockPath(state.repo, "t2", { runtimeDir });
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: 999_999_999,
        host: os.hostname(),
        start: new Date(0).toISOString(),
      }),
    );
    const handle = acquireRunLock(state.repo, "t2", { runtimeDir });
    expect(handle).not.toBeNull();
    const data = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    expect(data.pid).toBe(process.pid);
    handle!.release();
  });
}
