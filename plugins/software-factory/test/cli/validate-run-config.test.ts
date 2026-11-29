import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { resolveHarnessBinaries } from "../../src/cli/harnesses.js";
import { resolveAcpxCommand } from "../../src/harness/acpx/command.js";
import { YAML_LSP_BINARY } from "../../src/kernel/artifact-lsp.js";
import { loadRunConfig } from "../../src/kernel/config.js";
import type { RunConfig } from "../../src/kernel/types.js";
import { makeStubBinaries } from "../helpers/bin-stubs.js";
import { treeFile } from "../helpers/run-configs.js";
import {
  runValidate,
  runValidateChild,
  withTmp,
  writeFile,
} from "../helpers/validate.js";

/**
 * Executables a run config names, resolved the way pre-flight resolves them,
 * so a config that gains a harness needs no edit here. The YAML language
 * server is always stubbed: a repo layer may enable `lsp`.
 */
function stubNames(config: RunConfig): string[] {
  const names = new Set<string>();
  for (const [id, binary] of Object.entries(
    resolveHarnessBinaries(config.harnesses),
  )) {
    names.add(path.basename(binary ?? id));
  }
  for (const entry of Object.values(config.harnesses ?? {})) {
    if (entry.acpx?.raw) {
      names.add(path.basename(resolveAcpxCommand(entry.binary).binary));
    }
  }
  names.add(path.basename(YAML_LSP_BINARY));
  return [...names];
}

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
  it("validates every bootstrap/run file through its extends chain", () => {
    const base = treeFile("bootstrap/run/base.yaml");
    if (base === undefined)
      throw new Error("bootstrap/run/base.yaml not found");
    const dir = path.dirname(base);
    for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".yaml"))) {
      const file = path.join(dir, name);
      let config: RunConfig | undefined;
      expect(() => {
        config = loadRunConfig(file);
      }).not.toThrow();
      if (config === undefined) continue;
      const stubs = makeStubBinaries(stubNames(config));
      try {
        const result = runValidateChild(undefined, ["--run-config", file], {
          PATH: `${stubs}${path.delimiter}${process.env.PATH ?? ""}`,
        });
        expect(result.code, `${file}: ${result.err}`).toBe(0);
        expect(result.err).toBe("");
      } finally {
        fs.rmSync(stubs, { recursive: true, force: true });
      }
    }
  }, 30_000);

  it("validates the shipped repo config with the shipped self run config", () => {
    const repoFile = treeFile(".factory/repo.yaml");
    if (repoFile === undefined) throw new Error(".factory/repo.yaml not found");
    const runConfig = treeFile("bootstrap/run/self.yaml");
    if (runConfig === undefined)
      throw new Error("bootstrap/run/self.yaml not found");
    const stubs = makeStubBinaries(stubNames(loadRunConfig(runConfig)));
    try {
      const result = runValidateChild(repoFile, ["--run-config", runConfig], {
        PATH: `${stubs}${path.delimiter}${process.env.PATH ?? ""}`,
      });
      expect(result.code, `${repoFile}: ${result.err}`).toBe(0);
      expect(result.err).toBe("");
    } finally {
      fs.rmSync(stubs, { recursive: true, force: true });
    }
  });
});
