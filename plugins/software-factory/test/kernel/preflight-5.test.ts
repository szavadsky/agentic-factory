import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeFileSync } from "../../src/core/fs-retry.js";
import { aliasTiers, escalateToCycle } from "../../src/kernel/alias-tiers.js";
import { recordedBaseGates } from "../../src/kernel/baseline.js";
import { escalationFindings } from "../../src/kernel/preflight/checks.js";
import { writableRoot } from "../../src/kernel/preflight/writable.js";
import {
  fallbackAliasFindings,
  preflight,
} from "../../src/kernel/preflight.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  preflightFixture,
  preflightRefusal,
  RUN_HEAD_NO_HIGHEST,
} from "./preflight-helpers.js";

function registerPreFlightPart36(): void {
  it("warns about a fallback that names no alias", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "implementer: { harness: fake, model: implementer }",
        "implementer: { harness: fake, model: implementer, fallbacks: [{ alias: ghost }] }",
      ),
    );
    try {
      const result = await preflight(f.input);
      expect(result.findingWarnings).toContainEqual(
        expect.objectContaining({
          file: path.join(f.repo.dir, ".factory/run.yaml"),
          key: "aliases.implementer.fallbacks.0.alias",
          message: 'fallback alias "ghost" names no run-config alias',
          scope: "warning",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("warns about a fallback that names its own alias", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "implementer: { harness: fake, model: implementer }",
        "implementer: { harness: fake, model: implementer, fallbacks: [{ alias: implementer }] }",
      ),
    );
    try {
      const result = await preflight(f.input);
      const finding = (result.findingWarnings ?? []).find(
        (item) => item.key === "aliases.implementer.fallbacks.0.alias",
      );
      expect(finding?.scope).toBe("warning");
      expect(finding?.message).toContain("cycle");
      expect(finding?.message).toContain("implementer -> implementer");
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart37(): void {
  it("warns about a mutual fallback alias cycle", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "implementer: { harness: fake, model: implementer }",
        "implementer: { harness: fake, model: implementer, fallbacks: [{ alias: reviewer }] }",
      ).replace(
        "reviewer: { harness: fake, model: reviewer }",
        "reviewer: { harness: fake, model: reviewer, fallbacks: [{ alias: implementer }] }",
      ),
    );
    try {
      const result = await preflight(f.input);
      const findings = (result.findingWarnings ?? []).filter((item) =>
        item.key.endsWith(".fallbacks.0.alias"),
      );
      expect(findings.map((item) => item.key).sort()).toEqual([
        "aliases.implementer.fallbacks.0.alias",
        "aliases.reviewer.fallbacks.0.alias",
      ]);
      expect(findings.map((item) => item.scope).sort()).toEqual([
        "warning",
        "warning",
      ]);
      expect(findings.map((item) => item.message)).toContain(
        "fallback alias chain forms a cycle: implementer -> reviewer -> implementer",
      );
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart38(): void {
  it("reports a shared missing fallback target once per edge", () => {
    const findings = fallbackAliasFindings(
      {
        implementer: {
          harness: "fake",
          model: "impl",
          fallbacks: [{ alias: "reviewer" }],
        },
        reviewer: {
          harness: "fake",
          model: "rev",
          fallbacks: [{ alias: "ghost" }],
        },
        qa: {
          harness: "fake",
          model: "qa",
          fallbacks: [{ alias: "ghost" }],
        },
      },
      "run.yaml",
    );
    expect(findings).toEqual([
      {
        file: "run.yaml",
        key: "aliases.reviewer.fallbacks.0.alias",
        message: 'fallback alias "ghost" names no run-config alias',
      },
      {
        file: "run.yaml",
        key: "aliases.qa.fallbacks.0.alias",
        message: 'fallback alias "ghost" names no run-config alias',
      },
    ]);
  });
}

function registerPreFlightPart39(): void {
  it("accepts a fallback that reuses another alias's ladder", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "implementer: { harness: fake, model: implementer }",
        "implementer: { harness: fake, model: implementer, fallbacks: [{ alias: reviewer }] }",
      ).replace(
        "reviewer: { harness: fake, model: reviewer }",
        "reviewer: { harness: fake, model: reviewer, effort: max }",
      ),
    );
    try {
      await preflight(f.input);
      expect(f.configs.run.aliases.reviewer!.effort).toBe("max");
    } finally {
      f.repo.cleanup();
    }
  });

  it("warns about a worktree root inside the repository", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST +
        "sessions: { dir: .factory/sessions, keepRuns: 2, retention: short }\nworktreeRoot: .factory/worktrees\nrecords: { dir: RECORDS_DIR }\n",
    );
    try {
      // Resolving (rather than throwing a refusal) asserts this is a warning only.
      const result = await preflight(f.input);
      expect(result.findingWarnings).toContainEqual(
        expect.objectContaining({
          key: "worktreeRoot",
          message: expect.stringContaining("must be outside the repository"),
          scope: "warning",
        }),
      );
      expect(result.findingWarnings).toContainEqual(
        expect.objectContaining({
          key: "sessions.dir",
          scope: "warning",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart40(): void {
  it("refuses a base branch that does not exist", async () => {
    const f = await preflightFixture(
      undefined,
      "baseBranch: ghost\nartifactRoot: .factory/artifacts\n",
    );
    try {
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "baseBranch",
          file: path.join(f.repo.dir, ".factory/repo.yaml"),
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart41(): void {
  it("records and warns about a red base once, without aborting", async () => {
    const f = await preflightFixture(
      undefined,
      "baseBranch: main\nartifactRoot: .factory/artifacts\ngates:\n  - { id: never, command: test -f never.txt }\n",
    );
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (msg: string) => warnings.push(msg);
    try {
      const first = await preflight(f.input);
      expect((await first.base)?.fresh).toBe(true);
      expect((await first.base)?.ok).toBe(false);
      const second = await preflight(f.input);
      expect((await second.base)?.fresh).toBe(false);
      const baselines = (await f.input.store.listRecords()).filter(
        (r) => r.step === "baseline",
      );
      expect(baselines).toHaveLength(1);
      expect(baselines[0]!.ok).toBe(false);
      expect(warnings.join("\n")).toContain("is red; recorded once");
      expect(warnings.join("\n")).toContain("never");
    } finally {
      console.warn = original;
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart42(): void {
  it("baselines the integration head tasks start from, not the base branch", async () => {
    const f = await preflightFixture(
      undefined,
      "baseBranch: main\nartifactRoot: .factory/artifacts\ngates:\n  - { id: integration-red, command: test ! -f integration-red.txt }\n",
    );
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (msg: string) => warnings.push(msg);
    try {
      // Tasks branch from the integration head; main is green, that head is red.
      f.repo.git(["checkout", "-b", f.paths.integrationBranch]);
      f.repo.writeFile("integration-red.txt", "red\n");
      const integrationSha = f.repo.commit("integration red");
      f.repo.git(["checkout", "main"]);
      f.repo.writeFile("main-only.txt", "main\n");
      const mainSha = f.repo.commit("main moves on");
      expect(integrationSha).not.toBe(mainSha);

      const result = await preflight(f.input);
      expect((await result.base)?.commit).toBe(integrationSha);
      expect((await result.base)?.ok).toBe(false);
      const baselines = (await f.input.store.listRecords()).filter(
        (r) => r.step === "baseline",
      );
      expect(baselines).toHaveLength(1);
      expect(baselines[0]!.base).toBe(integrationSha);
      expect(warnings.join("\n")).toContain(f.paths.integrationBranch);
    } finally {
      console.warn = original;
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart43(): void {
  it("baselines the base tip when the integration branch only lags it", async () => {
    const f = await preflightFixture(
      undefined,
      "baseBranch: main\nartifactRoot: .factory/artifacts\ngates:\n  - { id: stale, command: test ! -f broken.txt }\n",
    );
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (msg: string) => warnings.push(msg);
    try {
      // The integration head is an old red base commit; main has fixed it, so
      // recovery fast-forwards the integration branch onto the base tip.
      f.repo.writeFile("broken.txt", "red\n");
      const redSha = f.repo.commit("base is red here");
      f.repo.git(["branch", f.paths.integrationBranch, redSha]);
      removeFileSync(path.join(f.repo.dir, "broken.txt"));
      const greenSha = f.repo.commit("base fixed");

      const result = await preflight(f.input);
      expect((await result.base)?.commit).toBe(greenSha);
      expect((await result.base)?.ok).toBe(true);
      const baselines = (await f.input.store.listRecords()).filter(
        (r) => r.step === "baseline",
      );
      expect(baselines).toHaveLength(1);
      expect(baselines[0]!.base).toBe(greenSha);
      expect(warnings).toEqual([]);
    } finally {
      console.warn = original;
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart44(): void {
  it("does not record a gate that could not run as base-red", async () => {
    const f = await preflightFixture(
      undefined,
      "baseBranch: main\nartifactRoot: .factory/artifacts\ngates:\n  - { id: missing, command: no-such-factory-gate-command }\n",
    );
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (msg: string) => warnings.push(msg);
    try {
      // the infra run keeps the last trusted per-repo set instead of emptying it.
      const older = f.repo.git(["rev-parse", "HEAD"]).stdout;
      await f.input.store.appendRecord(
        {
          iteration: 0,
          step: "baseline",
          round: 1,
          actor: "script",
          base: older,
        },
        {
          ok: false,
          checks: [
            {
              name: "missing",
              ok: false,
              summary: "exit 1",
              output: "old red",
              fingerprint: "old",
            },
          ],
        },
      );
      f.repo.writeFile("newer.txt", "newer\n");
      f.repo.commit("head moves past the old baseline");

      const first = await preflight(f.input);
      expect((await first.base)?.infra).toBe(true);
      const recorded = recordedBaseGates(await f.input.store.listRecords());
      expect(recorded?.commit).toBe(older);
      expect(recorded?.checks[0]?.output).toBe("old red");

      // Nothing was cached as red: the next launch runs the gate again.
      const second = await preflight(f.input);
      expect((await second.base)?.infra).toBe(true);
      const records = await f.input.store.listRecords();
      expect(records.filter((r) => r.step === "baseline")).toHaveLength(1);
      expect(records.filter((r) => r.step === "baseline-infra")).toHaveLength(
        2,
      );
      expect(warnings.join("\n")).toContain("could not be checked");
      expect(warnings.join("\n")).toContain("not recorded as red");
    } finally {
      console.warn = original;
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart45(): void {
  it("a fallback cycle outside the walk root warns at preflight and is skipped at ladder resolution", () => {
    const aliases = {
      a: { harness: "fake", model: "a", fallbacks: [{ alias: "b" }] },
      b: { harness: "fake", model: "b", fallbacks: [{ alias: "c" }] },
      c: { harness: "fake", model: "c", fallbacks: [{ alias: "b" }] },
    };
    expect(
      fallbackAliasFindings(aliases, "run.yaml").map((f) => f.message),
    ).toContain("fallback alias chain forms a cycle: b -> c -> b");
    expect(
      aliasTiers(aliases, "a").map((tier) =>
        typeof tier === "object" ? tier.alias : tier,
      ),
    ).toEqual(["a", "b", "c"]);
  });

  it("an escalateTo cycle rejects with one message at preflight and in the shared walk", () => {
    const aliases = {
      pm: { harness: "fake", model: "pm", escalateTo: "esc" },
      esc: { harness: "fake", model: "esc", escalateTo: "pm" },
    };
    expect(
      escalationFindings(aliases, "run.yaml").map((f) => f.message),
    ).toContain("escalateTo chain forms a cycle: pm -> esc -> pm");
    expect(escalateToCycle(aliases, "pm")).toBe(
      "escalateTo chain forms a cycle: pm -> esc -> pm",
    );
    expect(
      escalateToCycle({ pm: { harness: "fake", model: "pm" } }, "pm"),
    ).toBeUndefined();
  });
}

describe("pre-flight", () => {
  registerPreFlightPart36();

  registerPreFlightPart37();

  registerPreFlightPart38();

  registerPreFlightPart39();

  registerPreFlightPart40();

  registerPreFlightPart41();

  registerPreFlightPart42();

  registerPreFlightPart43();

  registerPreFlightPart44();

  registerPreFlightPart45();
});

describe("preflight writable root", () => {
  it("reports an error for a regular-file parent and removes nothing", async () => {
    const root = makeTmp("preflight-writable-");
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const file = path.join(root, "file");
      fs.writeFileSync(file, "keep me\n");
      const child = path.join(file, "child");
      const error = await writableRoot(child);
      expect(error).toBeDefined();
      expect(fs.readFileSync(file, "utf8")).toBe("keep me\n");
      expect(fs.existsSync(child)).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it.skipIf(process.platform === "win32")(
    "reports an error for a dangling symlink parent and removes nothing",
    async () => {
      const root = makeTmp("preflight-writable-");
      const warn = spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const target = path.join(root, "missing-target");
        const link = path.join(root, "dangling");
        fs.symlinkSync(target, link);
        const child = path.join(link, "child");
        const error = await writableRoot(child);
        expect(error).toBeDefined();
        expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
        expect(fs.readlinkSync(link)).toBe(target);
        expect(fs.existsSync(target)).toBe(false);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    },
  );
});
