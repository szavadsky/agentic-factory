import { beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  packRelease,
  type PackReleaseResult,
} from "../../scripts/pack-release.js";
import { repoTargetProblems } from "../../scripts/pack-release-files.js";
import { MANIFEST } from "../../scripts/plugin-manifest.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";
import { validRunConfig } from "../helpers/validate.js";

const BUN = process.execPath;
const LINK = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
// beforeAll packs via bun-build spawns; AV-host spawn latency exceeds Bun's 5s default.
const TEST_TIMEOUT_MS = 180_000;
if (process.platform === "win32") setDefaultTimeout(TEST_TIMEOUT_MS);

function run(cmd: readonly string[], cwd: string) {
  const result = spawnSync(cmd[0] ?? "", cmd.slice(1), {
    cwd,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  return {
    status: result.status,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

function relativeFiles(root: string, relDir = ""): string[] {
  const dir = relDir === "" ? root : path.join(root, relDir);
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...relativeFiles(root, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

function danglingLinks(root: string): string[] {
  const problems: string[] = [];
  const files = relativeFiles(root).filter((file) => file.endsWith(".md"));
  for (const rel of files) {
    const abs = path.join(root, rel);
    const text = fs.readFileSync(abs, "utf8");
    for (const match of text.matchAll(LINK)) {
      const raw = match[1] ?? "";
      if (raw === "" || raw.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(raw))
        continue;
      const target = raw.split("#")[0] ?? "";
      if (target === "") continue;
      const resolved = path.resolve(
        path.dirname(abs),
        decodeURIComponent(target),
      );
      const inside = path.relative(root, resolved);
      if (inside.startsWith("..") || !fs.existsSync(resolved)) {
        problems.push(`${rel} -> ${raw}`);
      }
    }
  }
  return problems;
}

let packed: PackReleaseResult;
let outRoot: string;
let packRoot: string;

beforeAll(() => {
  outRoot = makeTmp("pack-release-out-");
  packed = packRelease({ outDir: outRoot });
  const extractRoot = makeTmp("pack-release-extract-");
  // A relative archive name: an absolute `C:\...` reads as a remote host to
  // GNU tar on Windows.
  const untar = spawnSync(
    "tar",
    ["-xzf", path.basename(packed.tarball), "-C", extractRoot],
    { cwd: path.dirname(packed.tarball), encoding: "utf8" },
  );
  if (untar.status !== 0) {
    throw new Error(`tar extract failed: ${untar.stderr || untar.stdout}`);
  }
  packRoot = path.join(extractRoot, path.basename(packed.dir));
});

describe("packRelease", () => {
  it("writes the staged plugin and deterministic tarball with only runtime files", () => {
    const name = `software-factory-${packed.version}`;
    expect(path.basename(packed.dir)).toBe(name);
    expect(path.basename(packed.tarball)).toBe(`${name}.tar.gz`);
    expect(fs.statSync(packed.tarball).size).toBeGreaterThan(0);
    expect(packed.dir).toBe(path.join(outRoot, name));

    const files = relativeFiles(packRoot);
    expect(files).toContain("bin/factory.js");
    expect(files).toContain("bin/console-wrapper.js");
    expect(files).toContain("bin/frontmatter.js");
    expect(files).toContain("bin/yaml-server.js");
    expect(files).toContain(MANIFEST);
    expect(files).toContain("README.md");
    expect(files).toContain("LICENSE");
    expect(files).toContain("docs/prompt-templates.md");
    expect(files).toContain("config/process.yaml");
    expect(files).toContain("config/cicd-repair-task.md");
    expect(files).toContain("config/prompt-budgets.json");
    expect(files).toContain("config/prompt-unmigrated-tops.json");
    expect(files).toContain("config/prompt-artifact-vars.json");
    expect(files).toContain("config/prompt-literal-names.json");
    expect(files).toContain("skills/run-factory/SKILL.md");
    expect(files).toContain("skills/prepare-goal/SKILL.md");
    expect(files).toContain("prompts/top/initial/implementer.md");
    expect(files).toContain("vendor/pico.min.css");

    expect(files.some((file) => file.startsWith("src/"))).toBe(false);
    expect(files.some((file) => file.startsWith("test/"))).toBe(false);
    expect(files.some((file) => file.startsWith("node_modules/"))).toBe(false);
    expect(files.some((file) => file.startsWith("scripts/"))).toBe(false);
    expect(files.some((file) => file.startsWith("skills/release/"))).toBe(
      false,
    );

    const forbiddenNames = new Set([
      "file-size-allowlist.json",
      "duplicate-helpers-allowlist.json",
      "test-suites.json",
      "test-quarantine.json",
      "real-names.json",
      "biome.json",
      "tsconfig.json",
      "bun.lock",
    ]);
    const shippedNames = files.map((file) => path.posix.basename(file));
    expect(shippedNames.filter((file) => forbiddenNames.has(file))).toEqual([]);
  });

  it("resolves every relative Markdown link inside the packed tree", () => {
    expect(danglingLinks(packRoot)).toEqual([]);
  });

  it("runs the packed CLI from a clean cwd and renders prompts from the pack", () => {
    const clean = makeTmp("pack-release-cwd-");
    const cli = path.join(packRoot, "bin", "factory.js");
    const help = run([BUN, cli, "--help"], clean);
    expect(help.status).toBe(0);
    expect(help.output).toContain("software-factory");

    const version = run([BUN, cli, "--version"], clean);
    expect(version.status).toBe(0);
    expect(version.output).toContain(`software-factory ${packed.version}`);

    const repo = makeTmp("pack-release-repo-");
    writeTmpFile(repo, ".factory/repo.yaml", "baseBranch: main\n");
    const runFile = path.join(repo, ".factory", "run.yaml");
    writeTmpFile(repo, ".factory/run.yaml", validRunConfig());

    const validate = run([BUN, cli, "validate", "--offline", runFile], clean);
    expect(validate.output).toContain("valid");
    expect(validate.status).toBe(0);

    const renders = makeTmp("pack-release-prompts-");
    const dryRun = run(
      [BUN, cli, "prompts", "--dry-run", "--repo", repo, "--out", renders],
      clean,
    );
    expect(dryRun.status).toBe(0);
    const rendered = relativeFiles(renders);
    expect(rendered.some((file) => file.includes("implementer"))).toBe(true);

    // Removing a shipped prompt must break the render: the pack's own tree is
    // read, not a source checkout that happens to exist on this machine.
    fs.rmSync(
      path.join(packRoot, "prompts", "top", "initial", "implementer.md"),
    );
    const missing = run(
      [BUN, cli, "prompts", "--dry-run", "--repo", repo],
      clean,
    );
    expect(missing.status).not.toBe(0);
    expect(missing.output).toContain("implementer");
  }, 180_000);

  it("rejects a staged dangling link naming the file and target", () => {
    let error: Error | undefined;
    try {
      packRelease({
        outDir: makeTmp("pack-release-bad-out-"),
        afterStage: (stageDir) => {
          fs.appendFileSync(
            path.join(stageDir, "README.md"),
            "\n[dangling](missing-doc.md)\n",
          );
        },
      });
    } catch (err) {
      error = err as Error;
    }
    expect(error?.message).toContain("README.md");
    expect(error?.message).toContain("missing-doc.md");
  });

  it("flags repo-root-only references in shipped skills and allows worktree paths", () => {
    const stage = makeTmp("pack-release-refs-");
    writeTmpFile(
      stage,
      "skills/run-factory/SKILL.md",
      "Run from plugins/software-factory; see bootstrap/run/base.yaml\n",
    );
    writeTmpFile(
      stage,
      "prompts/top/messages/bootstrap-assignment.md",
      "Read `bootstrap/assignments/RULES.md` in the target worktree.\n",
    );
    const problems = repoTargetProblems(stage);
    expect(
      problems.some((line) => line.includes("skills/run-factory/SKILL.md")),
    ).toBe(true);
    expect(problems.some((line) => line.includes("bootstrap-assignment"))).toBe(
      false,
    );
  });
});
