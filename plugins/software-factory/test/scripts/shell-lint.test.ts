import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { runLintGate } from "../../scripts/lint.js";
import { MANIFEST } from "../../scripts/plugin-manifest.js";
import {
  scanShellSource,
  shellLintProblems,
} from "../../scripts/shell-lint.js";
import { treeFile } from "../helpers/run-configs.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

const PACKAGE = path.join(import.meta.dir, "..", "..");
const LINT_GATE = path.join(PACKAGE, "scripts", "lint.ts");

describe("scanShellSource", () => {
  it("accepts argument-forwarding wrappers, comments, and quoted literals", () => {
    const clean = [
      "#!/usr/bin/env bash",
      "# Comment mentioning if, for, while, [model], && and ||",
      'exec bun "$(dirname "$(readlink -f "$0")")/gates.ts" "$@"',
      "",
    ].join("\n");
    expect(scanShellSource(clean)).toEqual([]);

    const quotedArgs = [
      "#!/usr/bin/env bash",
      'FOO="bar" exec bun test "if for while [ -d x ] && true" "$@"',
      "",
    ].join("\n");
    expect(scanShellSource(quotedArgs)).toEqual([]);
  });

  it("rejects conditionals in command position, subshells, and lists", () => {
    expect(scanShellSource("if true; then echo ok; fi\n")).toEqual([
      { line: 1, message: 'uses conditional "if"' },
    ]);
    expect(scanShellSource('case "$1" in a) echo a;; esac\n')).toEqual([
      { line: 1, message: 'uses conditional "case"' },
    ]);
    expect(scanShellSource('[ -d "$1" ]\n')).toEqual([
      { line: 1, message: 'uses conditional "["' },
    ]);
    expect(scanShellSource('[[ -n "$1" ]]\n')).toEqual([
      { line: 1, message: 'uses conditional "[["' },
    ]);
    expect(scanShellSource('test -f "$1"\n')).toEqual([
      { line: 1, message: 'uses conditional "test"' },
    ]);
    expect(scanShellSource("(( x > 0 ))\n")).toEqual([
      { line: 1, message: 'uses conditional "(("' },
    ]);
    expect(scanShellSource("echo ok && echo more || exit 1\n")).toEqual([
      { line: 1, message: 'uses conditional operator "&&"' },
      { line: 1, message: 'uses conditional operator "||"' },
    ]);
    expect(
      scanShellSource('echo "$(if true; then echo nested; fi)"\n'),
    ).toEqual([{ line: 1, message: 'uses conditional "if"' }]);
    expect(scanShellSource("FOO=1 test -d /tmp\n")).toEqual([
      { line: 1, message: 'uses conditional "test"' },
    ]);
  });

  it("rejects loops and reports accurate line numbers", () => {
    const script = [
      "#!/usr/bin/env bash",
      "# comment",
      'for x in "$@"; do echo "$x"; done',
      'while read -r line; do echo "$line"; done',
      "until false; do break; done",
      "select opt in a b; do break; done",
      "",
    ].join("\n");
    expect(scanShellSource(script)).toEqual([
      { line: 3, message: 'uses loop "for"' },
      { line: 4, message: 'uses loop "while"' },
      { line: 5, message: 'uses loop "until"' },
      { line: 6, message: 'uses loop "select"' },
    ]);
  });
});

describe("shellLintProblems", () => {
  it("checks tracked .sh files in a git repo and ignores untracked ones", () => {
    const repo = createTmpRepo();
    try {
      repo.writeFile("clean.sh", '#!/usr/bin/env bash\nexec bun run "$@"\n');
      repo.writeFile(
        "bad.sh",
        "#!/usr/bin/env bash\nif true; then exit 1; fi\n",
      );
      repo.commit("tracked shell scripts");
      // Untracked script with a loop must not be flagged when git-tracked check runs.
      repo.writeFile(
        "untracked.sh",
        "#!/usr/bin/env bash\nfor x in 1 2; do echo $x; done\n",
      );

      expect(shellLintProblems(repo.dir)).toEqual([
        'shell lint: bad.sh:2 uses conditional "if"; .sh files only pass arguments',
      ]);
    } finally {
      repo.cleanup();
    }
  });

  it("holds every tracked .sh file in this repository clean", () => {
    const dispatchSh = treeFile("bootstrap/dispatch.sh");
    if (!dispatchSh) return;
    const repoRoot = path.resolve(path.dirname(dispatchSh), "..");
    expect(shellLintProblems(repoRoot)).toEqual([]);
  });
});

/** A package with stubbed tools and a wrapper script, ready to commit. */
function stagePackage(repo: TmpRepo, wrapSource: string): string {
  const pkg = path.join(repo.dir, "pkg");
  fs.mkdirSync(path.join(pkg, "node_modules", ".bin"), { recursive: true });
  for (const tool of ["biome", "knip"]) {
    const bin = path.join(pkg, "node_modules", ".bin", tool);
    fs.writeFileSync(bin, "#!/usr/bin/env bash\nexit 0\n");
    fs.chmodSync(bin, 0o755);
  }
  repo.writeFile(
    `pkg/${MANIFEST}`,
    JSON.stringify({ name: "fixture-plugin", skills: "./skills/" }),
  );
  repo.writeFile(
    "pkg/skills/run/SKILL.md",
    "---\nname: run\ndescription: Run it.\n---\n",
  );
  repo.writeFile("scripts/wrap.sh", wrapSource);
  return pkg;
}

/**
 * The lint gate on `pkg` in-process. The env override wraps a synchronous
 * call, so no other test can observe it.
 */
function gateLocal(
  pkg: string,
  tree: string,
): { code: number; output: string } {
  const prev = process.env.FACTORY_TREE_ROOT;
  process.env.FACTORY_TREE_ROOT = tree;
  try {
    return runLintGate(pkg);
  } finally {
    if (prev === undefined) delete process.env.FACTORY_TREE_ROOT;
    else process.env.FACTORY_TREE_ROOT = prev;
  }
}

describe("shell lint in the lint gate", () => {
  it("passes a clean repo and fails when a tracked .sh file adds logic", () => {
    const repo = createTmpRepo();
    try {
      const pkg = stagePackage(repo, '#!/usr/bin/env bash\nexec bun "$@"\n');
      repo.commit("clean wrapper");

      expect(gateLocal(pkg, repo.dir).code).toBe(0);

      repo.writeFile(
        "scripts/wrap.sh",
        '#!/usr/bin/env bash\n[ -n "$1" ] || exit 1\nexec bun "$@"\n',
      );
      repo.commit("conditional in wrapper");

      const fail = gateLocal(pkg, repo.dir);
      expect(fail.code).toBe(1);
      expect(fail.output).toContain("shell lint: scripts/wrap.sh:2");
    } finally {
      repo.cleanup();
    }
  }, 20_000);

  it("pins the CLI exit code and tree-root wiring on a dirty wrapper", () => {
    const repo = createTmpRepo();
    try {
      const pkg = stagePackage(
        repo,
        '#!/usr/bin/env bash\n[ -n "$1" ] || exit 1\nexec bun "$@"\n',
      );
      repo.commit("conditional in wrapper");

      const result = spawnSync(process.execPath, [LINT_GATE, pkg], {
        encoding: "utf8",
        env: { ...process.env, FACTORY_TREE_ROOT: repo.dir },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("shell lint: scripts/wrap.sh:2");
    } finally {
      repo.cleanup();
    }
  }, 20_000);
});
