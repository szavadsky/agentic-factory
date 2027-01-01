import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";
import { dispatch } from "../../src/cli/dispatch.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { setLogLevel } from "../../src/core/logger.js";
import { SCRATCH_OWNER_FILE } from "../../src/core/scratch-owner.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { HarnessFactoryContext } from "../../src/kernel/launch.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

/** A repo whose run config declares one harness entry and the given alias lines. */
function canaryRepo(
  aliases: string[] = ["  implementer: { harness: fake, model: fake-impl }"],
): TmpRepo {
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
      ...aliases,
      "harnesses:",
      "  fake:",
      "    binary: /bin/true",
      '    compaction: { enabled: false, reason: "the fake keeps no sessions" }',
      "semaphores: [{ name: overall, max: 1 }]",
      "limits: { iterations: 1, overallSemaphore: overall }",
      `worktreeRoot: ../${base}-wt`,
      `sessions: { dir: ../${base}-sessions, keepRuns: 1, retention: short }`,
      "",
    ].join("\n"),
  );
  repo.commit("factory config");
  return repo;
}

function passingHarness(id = "fake"): FakeHarness {
  const harness = new FakeHarness({ id });
  harness.script((req) => fakeTurnResult(req, { text: stagedText(req) }), {
    fallback: true,
  });
  return harness;
}

interface Captured {
  code: number;
  out: string;
  err: string;
}

async function capture(fn: () => Promise<number>): Promise<Captured> {
  const originalLog = console.log;
  const originalErr = console.error;
  const out: string[] = [];
  const err: string[] = [];
  console.log = (...args: unknown[]) => out.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => err.push(args.map(String).join(" "));
  try {
    return { code: await fn(), out: out.join("\n"), err: err.join("\n") };
  } finally {
    console.log = originalLog;
    console.error = originalErr;
  }
}

function stagedText(req: { cwd: string; outcomePath?: string }): string {
  if (req.outcomePath === undefined) return "";
  const root = path.dirname(req.cwd);
  return [
    path.join(root, "artifacts", "tasks", "canary.md"),
    path.join(root, "records", "canary", "outcome", "context-map.md"),
  ]
    .map((file) => fs.readFileSync(file, "utf8"))
    .join("\n");
}

function promptKinds(harness: FakeHarness): string[] {
  return harness.calls.map((call) =>
    call.outcomePath !== undefined ? "canary task" : call.prompt,
  );
}

describe("factory canary", () => {
  registerCanaryFactory();
  registerCanaryEfforts();
  registerCanaryBigger();
  registerCanaryFail();
  registerCanaryLogLevel();
  registerCanaryRejections();
  registerCanaryCleanup();
  registerCanaryHelp();
});

function registerCanaryFactory(): void {
  it("probes through the registered harness factory with the run's config", async () => {
    const repo = canaryRepo();
    repo.writeFile(
      ".factory/prompts/top/messages/silence-probe.md",
      "overlay probe\n",
    );
    try {
      const harness = passingHarness();
      let seen: HarnessFactoryContext | undefined;
      const result = await capture(() =>
        dispatch(["canary", "--repo", repo.dir, "fake/fake-impl"], {
          harnessFactory: (context) => {
            seen = context;
            expect(fs.existsSync(context.sessionDir)).toBe(true);
            return { fake: harness };
          },
        }),
      );
      expect(result.code).toBe(0);
      expect(result.out).toContain("canary fake/fake-impl: pass");
      expect(promptKinds(harness)).toEqual(["canary trivial", "canary task"]);
      expect(harness.calls.map((call) => call.silenceProbe?.text)).toEqual([
        "overlay probe",
        "overlay probe",
      ]);
      expect(harness.calls[1]?.outcomePath).toBeDefined();
      expect(seen?.harnesses?.fake?.binary).toBe("/bin/true");
      expect(seen?.retention).toBe("short");
      const cwd = harness.calls[0]?.cwd;
      expect(cwd?.startsWith(os.tmpdir())).toBe(true);
      expect(fs.existsSync(cwd!)).toBe(false);
      expect(fs.existsSync(seen!.sessionDir)).toBe(false);
    } finally {
      repo.cleanup();
    }
  });
}

function effortCalls(harness: FakeHarness): (string | undefined)[] {
  return harness.calls.map((call) => call.effort);
}

function registerCanaryEfforts(): void {
  it("runs every effort the run config binds to the combination, and none when unbound", async () => {
    const repo = canaryRepo([
      "  implementer: { harness: fake, model: fake-impl, effort: medium }",
      "  reviewer:",
      "    harness: fake",
      "    model: fake-review",
      "    fallbacks:",
      "      - { model: fake-impl, effort: high }",
      "      - { alias: implementer }",
    ]);
    try {
      const bound = passingHarness();
      const result = await capture(() =>
        dispatch(["canary", "--repo", repo.dir, "fake/fake-impl"], {
          harnesses: { fake: bound },
        }),
      );
      expect(result.code).toBe(0);
      expect(effortCalls(bound)).toEqual(["medium", "medium", "high", "high"]);
      expect(result.out).toContain("canary fake/fake-impl effort medium: pass");
      expect(result.out).toContain("canary fake/fake-impl effort high: pass");

      const unbound = passingHarness();
      const unboundResult = await capture(() =>
        dispatch(["canary", "--repo", repo.dir, "fake/fake-other"], {
          harnesses: { fake: unbound },
        }),
      );
      expect(unboundResult.code).toBe(0);
      expect(effortCalls(unbound)).toEqual([undefined, undefined]);
      expect(unboundResult.out).toContain("canary fake/fake-other: pass");
    } finally {
      repo.cleanup();
    }
  });

  it("fails the probe naming the combination and effort when a bound set is refused", async () => {
    const repo = canaryRepo([
      "  implementer: { harness: fake, model: fake-impl, effort: max }",
    ]);
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req) =>
          fakeTurnResult(req, {
            stop: {
              kind: "infra",
              cause: "crash",
              details: "effort not found: max",
            },
          }),
        { when: (req) => req.effort === "max" },
      );
      const result = await capture(() =>
        dispatch(["canary", "--repo", repo.dir, "fake/fake-impl"], {
          harnesses: { fake: harness },
        }),
      );
      expect(result.code).toBe(1);
      expect(result.err).toContain("canary fake/fake-impl effort max: fail");
      expect(result.err).toContain("effort not found: max");
    } finally {
      repo.cleanup();
    }
  });
}

function registerCanaryBigger(): void {
  it("selects the bigger leg by the exact flag or token, never by a model-id substring", async () => {
    const repo = canaryRepo();
    try {
      const plain = passingHarness();
      const substring = await capture(() =>
        dispatch(["canary", "--repo", repo.dir, "fake/my-bigger-model"], {
          harnesses: { fake: plain },
        }),
      );
      expect(substring.code).toBe(0);
      expect(promptKinds(plain)).toEqual(["canary trivial", "canary task"]);

      const bigger = passingHarness();
      const result = await capture(() =>
        dispatch(["canary", "--repo", repo.dir, "fake/fake-impl", "--bigger"], {
          harnesses: { fake: bigger },
        }),
      );
      expect(result.code).toBe(0);
      expect(promptKinds(bigger)).toEqual([
        "canary trivial",
        "canary task",
        "canary bigger",
      ]);

      const bare = passingHarness();
      const bareResult = await capture(() =>
        dispatch(["canary", "--repo", repo.dir, "fake/fake-impl", "bigger"], {
          harnesses: { fake: bare },
        }),
      );
      expect(bareResult.code).toBe(0);
      expect(promptKinds(bare)).toEqual([
        "canary trivial",
        "canary task",
        "canary bigger",
      ]);

      const stray = passingHarness();
      const strayResult = await capture(() =>
        dispatch(["canary", "--repo", repo.dir, "fake/fake-impl", "bigg"], {
          harnesses: { fake: stray },
        }),
      );
      expect(strayResult.code).toBe(1);
      expect(strayResult.err).toContain("unexpected argument");
      expect(stray.calls).toHaveLength(0);
    } finally {
      repo.cleanup();
    }
  });
}

function registerCanaryFail(): void {
  it("fails on a stopped turn and names the goal that stopped", async () => {
    const repo = canaryRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req) =>
          fakeTurnResult(req, {
            stop: { kind: "infra", cause: "quota" },
          }),
        { fallback: true },
      );
      const result = await capture(() =>
        dispatch(["canary", "--repo", repo.dir, "fake/fake-impl"], {
          harnesses: { fake: harness },
        }),
      );
      expect(result.code).toBe(1);
      expect(result.err).toContain("canary fake/fake-impl: fail");
      expect(result.err).toContain("canary trivial stopped with infra");
      expect(harness.calls).toHaveLength(1);
    } finally {
      repo.cleanup();
    }
  });
}

function registerCanaryLogLevel(): void {
  it("honors the log level for quiet passes and loud failures", async () => {
    const repo = canaryRepo();
    try {
      const passing = passingHarness();
      const defaultResult = await capture(() =>
        dispatch(["canary", "--repo", repo.dir, "fake/fake-impl"], {
          harnesses: { fake: passing },
        }),
      );
      expect(defaultResult.code).toBe(0);
      expect(defaultResult.out).toContain("canary fake/fake-impl: pass");

      const quiet = passingHarness();
      const quietResult = await capture(() =>
        dispatch(
          [
            "canary",
            "--repo",
            repo.dir,
            "fake/fake-impl",
            "--log-level",
            "error",
          ],
          { harnesses: { fake: quiet } },
        ),
      );
      expect(quietResult.code).toBe(0);
      expect(quietResult.out).toBe("");

      const failing = new FakeHarness({ id: "fake" });
      failing.script(
        (req) =>
          fakeTurnResult(req, {
            stop: { kind: "infra", cause: "quota" },
          }),
        { fallback: true },
      );
      const failResult = await capture(() =>
        dispatch(
          [
            "canary",
            "--repo",
            repo.dir,
            "fake/fake-impl",
            "--log-level",
            "error",
          ],
          { harnesses: { fake: failing } },
        ),
      );
      expect(failResult.code).toBe(1);
      expect(failResult.err).toContain("canary fake/fake-impl: fail");
    } finally {
      setLogLevel("info");
      repo.cleanup();
    }
  });
}

function registerCanaryRejections(): void {
  it("rejects a missing or malformed combination", async () => {
    const repo = canaryRepo();
    try {
      const missing = await capture(() =>
        dispatch(["canary", "--repo", repo.dir], {
          harnesses: { fake: passingHarness() },
        }),
      );
      expect(missing.code).toBe(1);
      expect(missing.err).toContain(
        "canary requires a <harness/model> combination",
      );

      const malformed = await capture(() =>
        dispatch(["canary", "--repo", repo.dir, "fake"], {
          harnesses: { fake: passingHarness() },
        }),
      );
      expect(malformed.code).toBe(1);
      expect(malformed.err).toContain('got "fake"');
    } finally {
      repo.cleanup();
    }
  });

  it("fails loudly when the named harness is not registered", async () => {
    const repo = canaryRepo();
    try {
      const result = await capture(() =>
        dispatch(["canary", "--repo", repo.dir, "ghost/model"], {
          harnesses: { fake: passingHarness() },
        }),
      );
      expect(result.code).toBe(1);
      expect(result.err).toContain('harness "ghost" is not registered');
    } finally {
      repo.cleanup();
    }
  });
}

function registerCanaryHelp(): void {
  it("documents the command and its bigger flag", async () => {
    const help = await capture(() => dispatch(["canary", "--help"]));
    expect(help.code).toBe(0);
    expect(help.out).toContain("factory canary <harness/model> [--bigger]");
    const root = await capture(() => dispatch([]));
    expect(root.out).toContain("canary");
  });
}

function registerCanaryCleanup(): void {
  it("cleans up its temporary workspace and session dir", async () => {
    const repo = canaryRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      let workspacePid: number | undefined;
      harness.script(
        (req) => {
          workspacePid = (
            JSON.parse(
              fs.readFileSync(
                path.join(path.dirname(req.cwd), SCRATCH_OWNER_FILE),
                "utf8",
              ),
            ) as { pid: number }
          ).pid;
          return fakeTurnResult(req, { text: stagedText(req) });
        },
        { fallback: true },
      );
      let seen: HarnessFactoryContext | undefined;
      let sessionPid: number | undefined;
      const result = await capture(() =>
        dispatch(["canary", "--repo", repo.dir, "fake/fake-impl"], {
          harnessFactory: (context) => {
            seen = context;
            expect(fs.existsSync(context.sessionDir)).toBe(true);
            const stamp = path.join(context.sessionDir, SCRATCH_OWNER_FILE);
            expect(fs.existsSync(stamp)).toBe(true);
            sessionPid = (
              JSON.parse(
                fs.readFileSync(
                  path.join(context.sessionDir, SCRATCH_OWNER_FILE),
                  "utf8",
                ),
              ) as { pid: number }
            ).pid;
            return { fake: harness };
          },
        }),
      );
      expect(result.code).toBe(0);
      expect(workspacePid).toBe(process.pid);
      expect(sessionPid).toBe(process.pid);
      const cwd = harness.calls[0]?.cwd;
      expect(cwd?.startsWith(os.tmpdir())).toBe(true);
      expect(fs.existsSync(cwd!)).toBe(false);
      expect(fs.existsSync(seen!.sessionDir)).toBe(false);
    } finally {
      repo.cleanup();
    }
  });

  it("fails the probe naming a temp dir a surviving holder keeps", async () => {
    const repo = canaryRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      let root: string | undefined;
      harness.script(
        (req) => {
          if (!root) root = path.dirname(req.cwd);
          return fakeTurnResult(req, { text: stagedText(req) });
        },
        { fallback: true },
      );
      const originalRmSync = fs.rmSync.bind(fs);
      const spy = spyOn(fs, "rmSync").mockImplementation(
        (target: fs.PathLike, options?: fs.RmOptions) => {
          if (root && target === root) {
            throw Object.assign(new Error("EIO: i/o error"), {
              code: "EIO",
            });
          }
          return originalRmSync(target, options);
        },
      );
      try {
        const result = await capture(() =>
          dispatch(["canary", "--repo", repo.dir, "fake/fake-impl"], {
            harnesses: { fake: harness },
          }),
        );
        expect(result.code).toBe(1);
        expect(root).toBeDefined();
        expect(result.err).toContain("canary could not remove");
        expect(result.err).toContain(root!);
        expect(result.err).not.toContain("canary left");
      } finally {
        spy.mockRestore();
        if (root !== undefined) removeTreeSync(root);
      }
    } finally {
      repo.cleanup();
    }
  });
}
