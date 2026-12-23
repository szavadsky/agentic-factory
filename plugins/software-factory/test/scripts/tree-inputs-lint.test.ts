import { describe, expect, it } from "bun:test";
import path from "node:path";
import { runLintGate } from "../../scripts/lint.js";
import { MANIFEST } from "../../scripts/plugin-manifest.js";
import { treeInputsProblems } from "../../scripts/tree-inputs-lint.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { stubTools } from "./lint-helpers.js";

const PKG = "plugins/software-factory";

/** A tree holding the package, with one read of every covered kind. */
function coveredTree(repo: TmpRepo): string {
  repo.writeFile(".gitignore", "node_modules/\n");
  repo.writeFile(`${PKG}/package.json`, "{}\n");
  repo.writeFile(
    `${PKG}/test/helpers/reads.ts`,
    [
      'import { treeFile } from "../../scripts/tree-file.js";',
      'treeFile(".gitignore");',
      'treeFile("plugins/self-improve");',
      "treeFile(`bootstrap/shakedown/run.sh`);",
      '// treeFile("tools/commented.sh")',
      "export const fixture = 'treeFile(\"tools/quoted.sh\")';",
      "",
    ].join("\n"),
  );
  repo.writeFile(
    "INTENT.md",
    [
      "[Design](./docs/DESIGN.md#top) [Area](docs/intent/area.md)",
      "[Site](https://example.com/a.md) `[code](tools/code.md)`",
      "[Outside](../elsewhere.md)",
      "",
    ].join("\n"),
  );
  repo.writeFile("bootstrap/shakedown/run.sh", "exec true\n");
  repo.writeFile("plugins/self-improve/install.sh", "exec true\n");
  repo.writeFile(`${PKG}/scripts/gates.sh`, "exec true\n");
  repo.commit("covered reads");
  return path.join(repo.dir, PKG);
}

function withRepo(run: (repo: TmpRepo) => void): void {
  const repo = createTmpRepo();
  try {
    run(repo);
  } finally {
    repo.cleanup();
  }
}

/** The problems without their shared prefix and remedy. */
function uncovered(pkg: string, tree: string): string[] {
  return treeInputsProblems(pkg, tree).map((problem) =>
    problem.replace(/^tree inputs lint: /, "").replace(/; cover it .*$/, ""),
  );
}

describe("tree inputs lint", () => {
  it("passes a tree whose every read above the package is covered", () => {
    withRepo((repo) => {
      const pkg = coveredTree(repo);
      repo.writeFile("tools/untracked.sh", "exec true\n");
      expect(uncovered(pkg, repo.dir)).toEqual([]);
    });
  });

  it("fails a treeFile() read outside every input, or one it cannot resolve", () => {
    withRepo((repo) => {
      const pkg = coveredTree(repo);
      repo.writeFile(
        `${PKG}/test/cli/new.test.ts`,
        [
          'treeFile(".factory/repo.yaml");',
          // A name that only extends a covered one, and a climb out of one.
          'treeFile("bootstrapped/run.sh");',
          'treeFile("docs/intent/../other.md");',
          'treeFile("docs");',
          "treeFile(`bootstrap/${name}`);",
          "",
        ].join("\n"),
      );
      const problems = uncovered(pkg, repo.dir);
      expect(problems.slice(0, 4)).toEqual([
        "test/cli/new.test.ts:1 reads .factory/repo.yaml",
        "test/cli/new.test.ts:2 reads bootstrapped/run.sh",
        "test/cli/new.test.ts:3 reads docs/intent/../other.md",
        "test/cli/new.test.ts:4 reads docs",
      ]);
      expect(problems[4]).toStartWith("test/cli/new.test.ts:5 passes");
      expect(problems).toHaveLength(5);
    });
  });

  it("fails an INTENT.md link outside the covered trees, present or not", () => {
    withRepo((repo) => {
      const pkg = coveredTree(repo);
      repo.writeFile("docs/other.md", "# Other\n");
      repo.writeFile(
        "INTENT.md",
        `[Other](docs/other.md) [Readme](${PKG}/README.md)\n`,
      );
      expect(uncovered(pkg, repo.dir)).toEqual([
        "INTENT.md links docs/other.md",
        `INTENT.md links ${PKG}/README.md`,
      ]);
    });
  });

  it("fails a tracked .sh file outside the covered trees and the package", () => {
    withRepo((repo) => {
      const pkg = coveredTree(repo);
      repo.writeFile("tools/new.sh", "exec true\n");
      repo.commit("new script");
      expect(uncovered(pkg, repo.dir)).toEqual([
        "the shell lint test reads tools/new.sh",
      ]);
    });
  });

  it("turns the lint gate red on an uncovered read", () => {
    withRepo((repo) => {
      const pkg = coveredTree(repo);
      stubTools(pkg);
      repo.writeFile(
        `${PKG}/${MANIFEST}`,
        JSON.stringify({ name: "fixture-plugin", skills: "./skills/" }),
      );
      repo.writeFile(
        `${PKG}/skills/run/SKILL.md`,
        "---\nname: run\ndescription: Run it.\n---\n",
      );
      repo.writeFile("tools/new.sh", "exec true\n");
      repo.commit("new script");

      const prev = process.env.FACTORY_TREE_ROOT;
      process.env.FACTORY_TREE_ROOT = repo.dir;
      try {
        const result = runLintGate(pkg);
        expect(result.code).toBe(1);
        expect(result.output).toContain("reads tools/new.sh");
      } finally {
        if (prev === undefined) delete process.env.FACTORY_TREE_ROOT;
        else process.env.FACTORY_TREE_ROOT = prev;
      }
    });
  }, 20_000);
});
