/** Goal setup under `gitBackEnd: grove` probes `gw` and the layout it names. */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  GROVE_INSTALL_COMMAND,
  GROVE_MIN_VERSION,
} from "../../src/kernel/backends/grove.js";
import { ConfigError, loadConfigs } from "../../src/kernel/config.js";
import type { Finding } from "../../src/kernel/findings.js";
import { makeTmp } from "../helpers/tmp.js";

/** A grove repo config and the layout file it names. */
function groveRepo(): string {
  const repoDir = makeTmp("factory-grove-preflight-");
  fs.mkdirSync(path.join(repoDir, ".factory"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, ".factory/repo.yaml"),
    "gitBackEnd:\n  name: grove\n  layout: grove.toml\n",
  );
  fs.writeFileSync(
    path.join(repoDir, "grove.toml"),
    `repo_dirs = [".."]\n\n[presets.demo]\nrepos = [${JSON.stringify(
      path.basename(repoDir),
    )}]\n`,
  );
  return repoDir;
}

/** A bin dir holding a `gw` stub that prints `version`. */
function stubbedGw(version: string): string {
  const dir = makeTmp("factory-grove-bin-");
  const gw = path.join(dir, "gw");
  fs.writeFileSync(gw, `#!/bin/sh\nprintf 'gw ${version}\\n'\n`);
  fs.chmodSync(gw, 0o755);
  return dir;
}

/** The probe resolves `gw` through PATH, so the test swaps it for the call only. */
function withPath<T>(dir: string, run: () => T): T {
  const previous = process.env.PATH;
  process.env.PATH = dir;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
}

/** The findings `loadConfigs` refuses with, or [] when it loads. */
function setupFindings(repoDir: string): Finding[] {
  try {
    loadConfigs(repoDir);
    return [];
  } catch (err) {
    if (err instanceof ConfigError) return err.findings;
    throw err;
  }
}

describe("grove goal setup", () => {
  it("accepts gw at the floor", () => {
    const repoDir = groveRepo();
    expect(withPath(stubbedGw("1.1.16"), () => setupFindings(repoDir))).toEqual(
      [],
    );
  });

  it("refuses gw below the floor, naming the floor and the install command", () => {
    const repoDir = groveRepo();
    const findings = withPath(stubbedGw("1.1.15"), () =>
      setupFindings(repoDir),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      file: path.join(repoDir, ".factory/repo.yaml"),
      key: "gitBackEnd",
    });
    expect(findings[0]!.message).toContain(GROVE_MIN_VERSION);
    expect(findings[0]!.message).toContain(GROVE_INSTALL_COMMAND);
  });

  it("refuses a missing gw, naming the install command", () => {
    const repoDir = groveRepo();
    const empty = makeTmp("factory-grove-empty-");
    const findings = withPath(empty, () => setupFindings(repoDir));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ key: "gitBackEnd" });
    expect(findings[0]!.message).toContain(GROVE_INSTALL_COMMAND);
  });

  it("refuses a missing layout beside a gw at the floor", () => {
    const repoDir = groveRepo();
    fs.rmSync(path.join(repoDir, "grove.toml"));
    expect(withPath(stubbedGw("1.1.16"), () => setupFindings(repoDir))).toEqual(
      [
        expect.objectContaining({
          file: path.join(repoDir, ".factory/repo.yaml"),
          key: "gitBackEnd",
          message: "git backend layout not found: grove.toml",
        }),
      ],
    );
  });
});
