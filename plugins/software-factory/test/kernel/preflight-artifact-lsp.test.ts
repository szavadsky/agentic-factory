import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { preflight } from "../../src/kernel/preflight.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  preflightFixture,
  RUN_HEAD_NO_HIGHEST,
  SPLIT_HARNESSES,
  splitHarnesses,
} from "./preflight-helpers.js";

/** The worker effort ladder for the split-harness cases. */
const WORKER_EFFORT = ["low", "medium", "high", "max"];

const LSP_RUN = `${SPLIT_HARNESSES}    config:
      settings: { path: settings.json, format: json, lsp: { at: servers, server: {} } }
lsp: true
`;

function preFlightArtifactLSPPart1() {
  const binaries = {
    worker: process.execPath,
    fake: process.execPath,
    "agent-x": process.execPath,
  };

  /** A PATH with git only: the base check still runs, the bun launcher check does not. */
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

  it("warns about worker with lsp enabled when the bun launcher is not on PATH", async () => {
    const f = await preflightFixture(LSP_RUN);
    const empty = makeTmp("no-bun-");
    toolPath(empty);
    try {
      const result = await withPath(empty, () =>
        preflight({
          ...f.input,
          harnesses: splitHarnesses(f, WORKER_EFFORT),
          binaries,
        }),
      );
      expect(result.findingWarnings).toContainEqual(
        expect.objectContaining({
          file: path.join(f.repo.dir, ".factory/run.yaml"),
          key: "lsp",
          message: expect.stringContaining(
            'lsp is enabled but "bun" is not on PATH',
          ),
          scope: "warning",
        }),
      );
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
  it("passes when a fake `bun` executable is on PATH", async () => {
    const f = await preflightFixture(LSP_RUN);
    const bin = makeTmp("has-bun-");
    toolPath(bin);
    fs.writeFileSync(path.join(bin, "bun"), "#!/bin/sh\n", {
      mode: 0o755,
    });
    try {
      await withPath(bin, () =>
        preflight({
          ...f.input,
          harnesses: splitHarnesses(f, WORKER_EFFORT),
          binaries,
        }),
      );
    } finally {
      f.repo.cleanup();
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  it("does not check the bun launcher for harnesses without an LSP surface", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace("limits:", "lsp: true\nlimits:"),
    );
    const empty = makeTmp("no-bun-fake-");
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
