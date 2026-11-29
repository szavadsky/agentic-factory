import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { loadRunConfig } from "../../src/kernel/config.js";
import { treeFile } from "../helpers/run-configs.js";
import { runValidate, withTmp, writeFile } from "../helpers/validate.js";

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

describe("shipped bootstrap run configs", () => {
  it("validates every bootstrap/run file through its extends chain", async () => {
    const base = treeFile("bootstrap/run/base.yaml");
    if (base === undefined)
      throw new Error("bootstrap/run/base.yaml not found");
    const dir = path.dirname(base);
    for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".yaml"))) {
      const file = path.join(dir, name);
      expect(() => loadRunConfig(file)).not.toThrow();
      const result = await runValidate(undefined, ["--run-config", file]);
      expect(result.code, `${file}: ${result.err}`).toBe(0);
      expect(result.err).toBe("");
    }
  });

  it("validates the shipped repo config with the shipped self run config", async () => {
    const repoFile = treeFile(".factory/repo.yaml");
    if (repoFile === undefined) throw new Error(".factory/repo.yaml not found");
    const runConfig = treeFile("bootstrap/run/self.yaml");
    if (runConfig === undefined)
      throw new Error("bootstrap/run/self.yaml not found");
    const result = await runValidate(repoFile, ["--run-config", runConfig]);
    expect(result.code, `${repoFile}: ${result.err}`).toBe(0);
    expect(result.err).toBe("");
  });
});
