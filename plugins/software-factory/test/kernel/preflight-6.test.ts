import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import type { Harness, ModelProbe, ModelRef } from "../../src/harness/types.js";
import { recordedBaseGates } from "../../src/kernel/baseline.js";
import { ConfigError, loadConfigs } from "../../src/kernel/config.js";
import { preflight } from "../../src/kernel/preflight.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import {
  preflightFixture,
  preflightRefusal,
  RUN_HEAD_NO_HIGHEST,
  rejectModels,
} from "./preflight-helpers.js";

/** A fake harness whose live session probe is its only model source. */
class ProbeHarness extends FakeHarness {
  constructor(
    id: string,
    private readonly models: readonly string[],
  ) {
    super({ id });
    this.probe = async (model: ModelRef): Promise<ModelProbe> => ({
      listed: this.models.includes(model.id),
      available: [...this.models],
      effort: null,
    });
  }
}

function registerPreFlightPart45(): void {
  it("does not record a failed baseline setup as base-red", async () => {
    const f = await preflightFixture(
      undefined,
      "baseBranch: main\nartifactRoot: .factory/artifacts\nsetup:\n  - exit 7\ngates: []\n",
    );
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (msg: string) => warnings.push(msg);
    try {
      const result = await preflight(f.input);
      expect((await result.base)?.infra).toBe(true);
      expect(
        recordedBaseGates(await f.input.store.listRecords()),
      ).toBeUndefined();
      expect(warnings.join("\n")).toContain("setup");
    } finally {
      console.warn = original;
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart46(): void {
  it.skipIf(process.platform === "win32")(
    "keeps the base-gate scratch out of the swept tmp prefix",
    async () => {
      // A private TMPDIR stands in for os.tmpdir(): the gate sweeps exactly the
      // prefix this package's own test helper sweeps, and must not reach the
      // worktree it is running in.
      const tmp = makeTmp("preflight-gate-tmp-");
      const probePrefix = path.join(tmp, "preflight-probe-");
      const cwdFile = path.join(tmp, "scratch-cwd.txt");
      const repoYaml = [
        "baseBranch: main",
        "artifactRoot: .factory/artifacts",
        "gates:",
        "  - id: sweep",
        "    command: |",
        `      rm -rf ${shellQuote(probePrefix)}*`,
        `      pwd > ${shellQuote(cwdFile)}`,
        "      test -f README.md",
        "",
      ].join("\n");
      const f = await preflightFixture(undefined, repoYaml);
      const previousTmp = process.env.TMPDIR;
      process.env.TMPDIR = tmp;
      try {
        const result = await preflight(f.input);
        expect((await result.base)?.fresh).toBe(true);
        expect((await result.base)?.checks.map((c) => c.ok)).toEqual([true]);

        const scratch = fs.readFileSync(cwdFile, "utf8").trim();
        expect(
          scratch.startsWith(path.resolve(f.paths.worktreeRoot) + path.sep),
        ).toBe(true);
        expect(scratch.startsWith(path.resolve(f.repo.dir) + path.sep)).toBe(
          false,
        );
        // Kept rather than deleted: the next baseline reuses its setup.
        expect(fs.existsSync(scratch)).toBe(true);
      } finally {
        if (previousTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = previousTmp;
        f.repo.cleanup();
        removeTreeSync(tmp);
      }
    },
  );
}

function ghostRun(): string {
  return RUN_HEAD_NO_HIGHEST.replace(
    "architect: { harness: fake, model: architect, effort: max }",
    "architect: { harness: fake, model: arch-ghost, effort: max, fallbacks: [{ harness: other, model: other-ghost }] }",
  )
    .replace(
      "implementer: { harness: fake, model: implementer }",
      "implementer: { harness: fake, model: implementer, fallbacks: [{ model: impl-ghost }] }",
    )
    .replace(
      "limits:",
      "  implementer-alt: { harness: fake, model: alt-ghost }\nlimits:",
    );
}

function registerPreFlightPart47(): void {
  it("refuses a role with no usable leg and warns about invalid models on surviving scopes", async () => {
    const f = await preflightFixture(ghostRun());
    try {
      // No boundary or step alias names this one: only `alternates` does.
      f.configs.process.flows["implement-review"]!.steps[0]!.alternates = [
        "implementer-alt",
      ];
      const file = path.join(f.repo.dir, ".factory/run.yaml");

      const failingHarnesses = new Map<string, Harness>([
        [
          "fake",
          rejectModels("fake", ["arch-ghost", "impl-ghost", "alt-ghost"]),
        ],
        ["other", rejectModels("other", ["other-ghost"])],
      ]);
      const err = await preflightRefusal({
        ...f.input,
        harnesses: failingHarnesses,
        baseGates: false,
      });
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.architect",
          message: expect.stringContaining(
            'role "architect" has no usable leg',
          ),
        }),
      );
      expect(err.findings).toContainEqual({
        file,
        key: "aliases.architect.model",
        message:
          'model "arch-ghost" is not listed by harness "fake"; available models: none',
        scope: "blocking",
      });
      expect(err.findings).toContainEqual({
        file,
        key: "aliases.architect.fallbacks.0.model",
        message:
          'fallback "other-ghost" is not listed by harness "other"; available models: none',
        scope: "blocking",
      });

      const warnedHarnesses = new Map<string, Harness>([
        ["fake", rejectModels("fake", ["impl-ghost", "alt-ghost"])],
        ["other", rejectModels("other", [])],
      ]);
      const warned = await preflight({
        ...f.input,
        harnesses: warnedHarnesses,
        baseGates: false,
      });
      const scopeWarnings = warned.findingWarnings ?? [];
      expect(scopeWarnings).toContainEqual(
        expect.objectContaining({
          key: "aliases.implementer.fallbacks.0.model",
          message:
            'fallback "impl-ghost" is not listed by harness "fake"; available models: none',
        }),
      );
      expect(scopeWarnings).toContainEqual(
        expect.objectContaining({
          key: "aliases.implementer-alt.model",
          message:
            'model "alt-ghost" is not listed by harness "fake"; available models: none',
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart48(): void {
  it("warns about a fallback from the live probe of the fallback's own harness", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "implementer: { harness: fake, model: implementer }",
        "implementer: { harness: fake, model: implementer, fallbacks: [{ harness: probing, model: far }] }",
      ),
    );
    try {
      const harnesses = new Map(f.input.harnesses);
      harnesses.set("probing", new ProbeHarness("probing", ["near"]));
      const result = await preflight({
        ...f.input,
        harnesses,
        baseGates: false,
      });
      expect(result.findingWarnings ?? []).toContainEqual({
        file: path.join(f.repo.dir, ".factory/run.yaml"),
        key: "aliases.implementer.fallbacks.0.model",
        message:
          'fallback "far" is not listed by harness "probing"; available models: near',
        scope: "warning",
      });
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart49(): void {
  it("warns instead of refusing before dispatch when an alternate leg's model is unlisted", async () => {
    const run = `${RUN_HEAD_NO_HIGHEST.replace(
      "implementer-b: { harness: fake, model: implementer-b }",
      "implementer-b: { harness: fake, model: alt-ghost }",
    )}worktreeRoot: WORKTREE_ROOT
sessions: { dir: SESSIONS_DIR, retention: short }
`;
    const f = await preflightFixture(run);
    try {
      // The same config passes when every model is listed: the warning is the
      // leg's model, not some other finding.
      await expect(
        preflight({ ...f.input, baseGates: false }),
      ).resolves.toBeDefined();
      const harness = rejectModels("fake", ["alt-ghost"]);
      const harnesses = new Map(f.input.harnesses);
      harnesses.set("fake", harness);
      const result = await preflight({
        ...f.input,
        harnesses,
        baseGates: false,
      });
      expect(result.findingWarnings ?? []).toContainEqual({
        file: path.join(f.repo.dir, ".factory/run.yaml"),
        key: "aliases.implementer-b.model",
        message:
          'model "alt-ghost" is not listed by harness "fake"; available models: none',
        scope: "warning",
      });
      expect(harness.calls).toEqual([]);
      expect(await f.input.store.listRecords()).toEqual([]);
    } finally {
      f.repo.cleanup();
    }
  });
}

/** A run config whose implementer owns pool "pool" and carries one fallback tier. */
function poolRun(tier: string): string {
  return RUN_HEAD_NO_HIGHEST.replace(
    "implementer: { harness: fake, model: implementer }",
    `implementer: { harness: fake, model: implementer, subscription: pool, fallbacks: [${tier}] }`,
  );
}

function registerSinglePoolAliasWarning(): void {
  it("warns that every leg of a single-pool alias draws on the same pool", async () => {
    const f = await preflightFixture(
      poolRun("{ model: near, sharesPool: true }"),
    );
    try {
      const result = await preflight(f.input);
      expect(result.findingWarnings ?? []).toContainEqual(
        expect.objectContaining({
          key: "aliases.implementer.fallbacks",
          message: expect.stringContaining(
            'every leg of alias "implementer" draws on pool "pool"',
          ),
          scope: "warning",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("does not warn about a single pool when a fallback names its own subscription", async () => {
    const f = await preflightFixture(
      poolRun("{ model: near, subscription: go }"),
    );
    try {
      const result = await preflight(f.input);
      expect(
        (result.findingWarnings ?? []).filter((w) =>
          w.message.includes("every leg of alias"),
        ),
      ).toEqual([]);
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart50(): void {
  registerFallbackPoolRefusal();
  registerFallbackPoolEdges();
  registerSinglePoolAliasWarning();
}

function registerFallbackPoolRefusal(): void {
  it("warns about a fallback that changes harness or model and names no pool", async () => {
    const f = await preflightFixture(
      poolRun("{ harness: fake, model: near, effort: high }"),
    );
    try {
      const result = await preflight(f.input);
      expect(result).toBeDefined();
      expect(result.findingWarnings ?? []).toContainEqual(
        expect.objectContaining({
          key: "aliases.implementer.fallbacks.0.subscription",
          message: expect.stringContaining("sharesPool: true"),
          scope: "warning",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("accepts a changed fallback that names its own subscription or shares the pool", async () => {
    for (const tier of [
      "{ model: near, subscription: go }",
      "{ model: near, sharesPool: true }",
    ]) {
      const f = await preflightFixture(poolRun(tier));
      try {
        await expect(preflight(f.input)).resolves.toBeDefined();
      } finally {
        f.repo.cleanup();
      }
    }
  });
}

function registerFallbackPoolEdges(): void {
  it("keeps an unchanged fallback on the alias subscription", async () => {
    const f = await preflightFixture(
      poolRun("{ model: implementer, effort: high }"),
    );
    try {
      await expect(preflight(f.input)).resolves.toBeDefined();
    } finally {
      f.repo.cleanup();
    }
  });

  it("does not demand a pool where no alias subscription exists to inherit", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "implementer: { harness: fake, model: implementer }",
        "implementer: { harness: fake, model: implementer, fallbacks: [{ model: near, effort: high }] }",
      ),
    );
    try {
      await expect(preflight(f.input)).resolves.toBeDefined();
    } finally {
      f.repo.cleanup();
    }
  });

  it("warns about sharesPool when the alias names no subscription", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "implementer: { harness: fake, model: implementer }",
        "implementer: { harness: fake, model: implementer, fallbacks: [{ model: near, sharesPool: true }] }",
      ),
    );
    try {
      const result = await preflight(f.input);
      expect(result).toBeDefined();
      expect(result.findingWarnings ?? []).toContainEqual(
        expect.objectContaining({
          key: "aliases.implementer.fallbacks.0.sharesPool",
          message: expect.stringContaining(
            "needs the alias to name a subscription",
          ),
          scope: "warning",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerProbeConcurrency(): void {
  it("probes two aliases concurrently", async () => {
    const f = await preflightFixture();
    try {
      const harness = f.input.harnesses.get("fake");
      if (!harness) throw new Error("fake harness is absent");
      let active = 0;
      let maxActive = 0;
      let release = () => {};
      const bothStarted = new Promise<void>((resolve) => {
        release = resolve;
      });
      const timer = setTimeout(release, 2_000);
      (harness as FakeHarness).probe = async (model) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (active >= 2) release();
        await bothStarted;
        active -= 1;
        return {
          listed: true,
          available: [model.id],
          effort: ["low", "high", "max"],
        };
      };
      const result = await preflight(f.input);
      await result.base;
      clearTimeout(timer);
      expect(maxActive).toBeGreaterThanOrEqual(2);
    } finally {
      f.repo.cleanup();
    }
  });
}

describe("pre-flight", () => {
  registerPreFlightPart45();

  registerPreFlightPart46();

  registerPreFlightPart47();

  registerPreFlightPart48();

  registerPreFlightPart49();

  registerPreFlightPart50();

  registerProbeConcurrency();
});

describe("configuration report", () => {
  it("collects every violation across layers into one report with file and key", () => {
    const repo = createTmpRepo();
    try {
      repo.writeFile(".factory/repo.yaml", "baseBranch: main\ngates: nope\n");
      repo.writeFile(
        ".factory/run.yaml",
        "aliases:\n  architect: { harness: 7, model: x }\nlimits: { iterations: 0 }\n",
      );
      repo.commit("broken config");
      try {
        loadConfigs(repo.dir);
        throw new Error("loadConfigs unexpectedly passed");
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        const error = err as ConfigError;
        const keys = error.findings.map(
          (f) => `${path.basename(f.file)}:${f.key}`,
        );
        expect(keys).toContain("repo.yaml:gates");
        expect(keys).toContain("run.yaml:aliases.architect.harness");
        expect(keys).toContain("run.yaml:limits.iterations");
        expect(error.report).toContain("3 violation(s)");
      }
    } finally {
      repo.cleanup();
    }
  });
});
