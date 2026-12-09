import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { preflight } from "../../src/kernel/preflight.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  preflightFixture,
  preflightRefusal,
  RUN_HEAD_NO_HIGHEST,
  SPLIT_HARNESSES,
  splitHarnesses,
} from "./preflight-helpers.js";

/** The omp effort ladder for the split-harness cases. */
const OMP_EFFORT = ["low", "medium", "high", "max"];

function preFlightArtifactLSPPart1() {
  const binaries = {
    omp: process.execPath,
    fake: process.execPath,
    "agent-x": process.execPath,
  };

  /** A PATH with git only: the base check still runs, the YAML server does not. */
  function toolPath(dir: string): void {
    const git = Bun.which("git");
    if (!git) throw new Error("git is not on PATH");
    fs.symlinkSync(git, path.join(dir, "git"));
  }

  function withPath<T>(dir: string, fn: () => Promise<T>): Promise<T> {
    const saved = process.env.PATH;
    process.env.PATH = dir;
    return fn().finally(() => {
      process.env.PATH = saved;
    });
  }

  it("refuses omp with lsp enabled when the YAML server is not on PATH", async () => {
    const f = await preflightFixture(
      SPLIT_HARNESSES.replace("limits:", "lsp: true\nlimits:"),
    );
    const empty = makeTmp("no-yamlls-");
    toolPath(empty);
    try {
      const err = await withPath(empty, () =>
        preflightRefusal({
          ...f.input,
          harnesses: splitHarnesses(f, OMP_EFFORT),
          binaries,
        }),
      );
      expect(err.findings).toContainEqual({
        file: path.join(f.repo.dir, ".factory/run.yaml"),
        key: "lsp",
        message:
          'lsp is enabled but "yaml-language-server" is not on PATH: omp does not ship the YAML language server',
      });
    } finally {
      f.repo.cleanup();
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  return { binaries, toolPath, withPath };
}

function preFlightArtifactLSPPart2(
  scope: ReturnType<typeof preFlightArtifactLSPPart1>,
) {
  const { toolPath, withPath, binaries } = scope;
  it("passes when the YAML server is on PATH", async () => {
    const f = await preflightFixture(
      SPLIT_HARNESSES.replace("limits:", "lsp: true\nlimits:"),
    );
    const bin = makeTmp("has-yamlls-");
    toolPath(bin);
    fs.writeFileSync(path.join(bin, "yaml-language-server"), "#!/bin/sh\n", {
      mode: 0o755,
    });
    try {
      await withPath(bin, () =>
        preflight({
          ...f.input,
          harnesses: splitHarnesses(f, OMP_EFFORT),
          binaries,
        }),
      );
    } finally {
      f.repo.cleanup();
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  it("does not check the YAML server for harnesses without an LSP surface", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace("limits:", "lsp: true\nlimits:"),
    );
    const empty = makeTmp("no-yamlls-fake-");
    toolPath(empty);
    try {
      await withPath(empty, () => preflight({ ...f.input, binaries }));
      expect(f.configs.run.aliases.architect!.effort).toBe("max");
    } finally {
      f.repo.cleanup();
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
}

/**
 * Fixture is POSIX only: it isolates PATH by writing `git` as a file symlink,
 * which Windows refuses without Developer Mode or admin (EPERM), and
 * `Bun.which` there resolves from the PATH the process started with, so the
 * in-process override isolates nothing; the gate is platform-neutral.
 */
describe.skipIf(process.platform === "win32")("pre-flight artifact LSP", () => {
  const scope1 = preFlightArtifactLSPPart1();
  preFlightArtifactLSPPart2(scope1);
});
