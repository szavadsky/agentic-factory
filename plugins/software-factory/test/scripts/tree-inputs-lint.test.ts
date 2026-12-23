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
      'import { treeFile as tf } from "../../scripts/tree-file.js";',
      'import * as tree from "../../scripts/tree-file.js";',
      'import { workflowProblems } from "../../scripts/ci-workflow-lint.js";',
      'import path, { resolve } from "node:path";',
      'tf("bootstrap/dispatch.sh");',
      'tree.treeFile("INTENT.md");',
      "workflowProblems({}, treeFile);",
      "type Resolver = typeof treeFile;",
      "const prev = process.env.FACTORY_TREE_ROOT;",
      "if (prev === undefined) delete process.env.FACTORY_TREE_ROOT;",
      "else process.env.FACTORY_TREE_ROOT = prev;",
      "const { FACTORY_TREE_ROOT: root } = process.env;",
      'if (root) path.join(root, "plugins", "self-improve");',
      'resolve(process.env.FACTORY_TREE_ROOT!, "docs/intent");',
      "const quoted = 'path.join(process.env.FACTORY_TREE_ROOT, \"tools\")';",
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

/** The problems of a covered tree given one more test source. */
function addedSource(lines: string[]): string[] {
  let problems: string[] = [];
  withRepo((repo) => {
    const pkg = coveredTree(repo);
    repo.writeFile(`${PKG}/test/cli/new.test.ts`, `${lines.join("\n")}\n`);
    problems = uncovered(pkg, repo.dir).map((problem) =>
      problem
        .replace("test/cli/new.test.ts:", "")
        .replace(", so its cache coverage cannot be checked", " (unchecked)"),
    );
  });
  return problems;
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

  it("fails a read through an aliased or namespace import of treeFile", () => {
    expect(
      addedSource([
        'import { treeFile as tf } from "../../scripts/tree-file.js";',
        'import * as tree from "../../scripts/tree-file.js";',
        'tf(".factory/repo.yaml");',
        "tf(name);",
        'tree.treeFile("tools/a.txt");',
        'tree["treeFile"]("tools/b.txt");',
      ]),
    ).toEqual([
      "3 reads .factory/repo.yaml",
      "4 passes treeFile() a path that is not a string literal (unchecked)",
      "5 reads tools/a.txt",
      "6 reads tools/b.txt",
    ]);
  });

  it("fails treeFile handed on as a value, whatever hides the path", () => {
    expect(
      addedSource([
        'import { treeFile, treeFile as tf } from "../../scripts/tree-file.js";',
        'import * as tree from "../../scripts/tree-file.js";',
        'import { workflowProblems } from "./other.js";',
        '["tools/a.txt"].map(treeFile);',
        "const alias = tf;",
        "workflowProblems({}, treeFile);",
        "load({ treeFile });",
        "load(tree);",
        "load(tree.treeFile);",
        "export { tf };",
        'export { treeFile as other } from "../../scripts/tree-file.js";',
        'await import("../../scripts/tree-file.js");',
      ]),
    ).toEqual([
      "4 hands treeFile on as a value (unchecked)",
      "5 hands treeFile on as a value (unchecked)",
      "6 hands treeFile on as a value (unchecked)",
      "7 hands treeFile on as a value (unchecked)",
      "8 hands treeFile on as a value (unchecked)",
      "9 hands treeFile on as a value (unchecked)",
      "10 hands treeFile on as a value (unchecked)",
      "11 re-exports tree-file.js (unchecked)",
      "12 imports tree-file.js other than by a static import (unchecked)",
    ]);
  });

  it("fails an uncovered or unfollowable path built from FACTORY_TREE_ROOT", () => {
    const unchecked =
      "uses FACTORY_TREE_ROOT other than to join literal segments onto it (unchecked)";
    expect(
      addedSource([
        'import path, { join } from "node:path";',
        "const root = process.env.FACTORY_TREE_ROOT;",
        'path.join(root as string, ".factory/repo.yaml");',
        'join(root ?? "", "docs", "other.md");',
        'path.resolve(process.env["FACTORY_TREE_ROOT"]!, "bootstrap", "../..");',
        'path.resolve(root!, "/bootstrap");',
        "path.join(root!, name);",
        "`${root}/tools`;",
        'root + "/tools";',
        "fs.readdirSync(root!);",
        "const copy = root;",
        'path.posix.join(copy!, "tools");',
        "const env = process.env;",
        'path.join(env.FACTORY_TREE_ROOT!, "tools");',
        "export const shared = process.env.FACTORY_TREE_ROOT;",
      ]),
    ).toEqual([
      "3 reads .factory/repo.yaml",
      "4 reads docs/other.md",
      "5 reads ..",
      "6 reads ../bootstrap",
      `7 ${unchecked}`,
      `8 ${unchecked}`,
      `9 ${unchecked}`,
      `10 ${unchecked}`,
      "12 reads tools",
      "14 reads tools",
      `15 ${unchecked}`,
    ]);
  });
});

describe("tree inputs lint env trace", () => {
  it("fails a read through an environment however it is reached", () => {
    expect(
      addedSource([
        'import { join } from "node:path";',
        'import proc from "node:process";',
        'import * as ns from "process";',
        'import { env as bunEnv } from "bun";',
        'const early = () => join(late.FACTORY_TREE_ROOT!, "tools/hoisted");',
        "const { env } = process;",
        'join(env.FACTORY_TREE_ROOT!, "tools/destructured");',
        'join(globalThis.process.env.FACTORY_TREE_ROOT!, "tools/global");',
        'join((process.env).FACTORY_TREE_ROOT!, "tools/parens");',
        "const p = process;",
        'join(p.env.FACTORY_TREE_ROOT!, "tools/alias");',
        'join(((process as NodeJS.Process)?.["env"])!.FACTORY_TREE_ROOT!, "tools/wrapped");',
        'join(global["process"].env.FACTORY_TREE_ROOT!, "tools/node-global");',
        'join(proc.env.FACTORY_TREE_ROOT!, "tools/default");',
        'join(ns.env.FACTORY_TREE_ROOT!, "tools/namespace");',
        'join(bunEnv.FACTORY_TREE_ROOT!, "tools/bun");',
        "const { process: q } = globalThis;",
        "const { env: renamed = {} } = q;",
        'join(renamed.FACTORY_TREE_ROOT!, "tools/renamed");',
        "const { env: { FACTORY_TREE_ROOT: nested } } = process;",
        'join(nested!, "tools/nested");',
        "const late = p.env;",
      ]),
    ).toEqual([
      "5 reads tools/hoisted",
      "7 reads tools/destructured",
      "8 reads tools/global",
      "9 reads tools/parens",
      "11 reads tools/alias",
      "12 reads tools/wrapped",
      "13 reads tools/node-global",
      "14 reads tools/default",
      "15 reads tools/namespace",
      "16 reads tools/bun",
      "19 reads tools/renamed",
      "21 reads tools/nested",
    ]);
  });

  it("fails a root it cannot follow out of an aliased environment", () => {
    const unchecked =
      "uses FACTORY_TREE_ROOT other than to join literal segments onto it (unchecked)";
    expect(
      addedSource([
        "const { env } = process;",
        "fs.readdirSync(env.FACTORY_TREE_ROOT!);",
        "export const { FACTORY_TREE_ROOT } = globalThis.process.env;",
      ]),
    ).toEqual([`2 ${unchecked}`, `3 ${unchecked}`]);
  });

  it("fails a read through a global, runtime or assigned alias", () => {
    expect(
      addedSource([
        'import { join } from "node:path";',
        "const g = globalThis;",
        'join(g.process.env.FACTORY_TREE_ROOT!, "tools/global");',
        "const b = Bun;",
        'join(b.env.FACTORY_TREE_ROOT!, "tools/bun");',
        "const m = import.meta;",
        'join(m.env.FACTORY_TREE_ROOT!, "tools/meta");',
        "let p, e, d, c;",
        "p = process;",
        'join(p.env.FACTORY_TREE_ROOT!, "tools/assigned");',
        "e ??= process.env;",
        'join(e.FACTORY_TREE_ROOT!, "tools/logical");',
        'join((c = process).env.FACTORY_TREE_ROOT!, "tools/inline");',
        "({ env: d } = process);",
        'join(d.FACTORY_TREE_ROOT!, "tools/pattern");',
        'const f = (a = process.env) => join(a.FACTORY_TREE_ROOT!, "tools/default");',
        "let early, late, x = process;",
        'const read = () => join(early.FACTORY_TREE_ROOT!, "tools/order");',
        "const copy = () => { early = late; };",
        "late = g.process.env;",
        "x = x.env;",
        'join(x.FACTORY_TREE_ROOT!, "tools/reused");',
      ]),
    ).toEqual([
      "3 reads tools/global",
      "5 reads tools/bun",
      "7 reads tools/meta",
      "10 reads tools/assigned",
      "12 reads tools/logical",
      "13 reads tools/inline",
      "15 reads tools/pattern",
      "16 reads tools/default",
      "18 reads tools/order",
      "22 reads tools/reused",
    ]);
  });

  it("fails a root assigned or defaulted out of an environment", () => {
    const unchecked =
      "uses FACTORY_TREE_ROOT other than to join literal segments onto it (unchecked)";
    expect(
      addedSource([
        "let r, s;",
        "r = process.env.FACTORY_TREE_ROOT;",
        "({ FACTORY_TREE_ROOT: s } = process.env);",
        "const f = ({ FACTORY_TREE_ROOT: t } = process.env) => t;",
      ]),
    ).toEqual([`2 ${unchecked}`, `3 ${unchecked}`, `4 ${unchecked}`]);
  });

  it("fails a read through a fallback, rest, property or argument", () => {
    expect(
      addedSource([
        'import { join } from "node:path";',
        "const p = injected ?? process;",
        'join(p.env.FACTORY_TREE_ROOT!, "tools/fallback");',
        "const c = flag ? process.env : injected;",
        'join(c.FACTORY_TREE_ROOT!, "tools/conditional");',
        "const { ...r } = process.env;",
        'join(r.FACTORY_TREE_ROOT!, "tools/rest");',
        "const copy = { ...process.env };",
        'join(copy.FACTORY_TREE_ROOT!, "tools/spread");',
        "const o = { p: process };",
        'join(o.p.env.FACTORY_TREE_ROOT!, "tools/property");',
        'const deep = { "a": { process } };',
        "const { a } = deep;",
        'join(a.process.env.FACTORY_TREE_ROOT!, "tools/nested");',
        "const late = {};",
        "late.self = late;",
        "late.e = process.env;",
        'join(late.self.e.FACTORY_TREE_ROOT!, "tools/written");',
        'const f = (q) => join(q.env.FACTORY_TREE_ROOT!, "tools/argument");',
        "f(process);",
        "function g({ env }, [skip], z = config) {",
        '  join(env.FACTORY_TREE_ROOT!, "tools/declared");',
        '  join(z.FACTORY_TREE_ROOT!, "tools/second");',
        "}",
        "const run = g;",
        "run(o.p, [], process.env);",
        'const box = { read(m) { join(m.FACTORY_TREE_ROOT!, "tools/method"); } };',
        "box.read(process.env);",
        '((n) => join(n.FACTORY_TREE_ROOT!, "tools/immediate"))(process.env);',
      ]),
    ).toEqual([
      "3 reads tools/fallback",
      "5 reads tools/conditional",
      "7 reads tools/rest",
      "9 reads tools/spread",
      "11 reads tools/property",
      "14 reads tools/nested",
      "18 reads tools/written",
      "19 reads tools/argument",
      "22 reads tools/declared",
      "23 reads tools/second",
      "27 reads tools/method",
      "29 reads tools/immediate",
    ]);
  });

  it("fails a root it cannot follow out of a property or argument", () => {
    const unchecked =
      "uses FACTORY_TREE_ROOT other than to join literal segments onto it (unchecked)";
    expect(
      addedSource([
        "const o = { p: process };",
        "fs.readdirSync(o.p.env.FACTORY_TREE_ROOT!);",
        "const f = (q) => fs.readdirSync(q.env.FACTORY_TREE_ROOT!);",
        "f(injected || process);",
        "({ FACTORY_TREE_ROOT: o.r } = process.env);",
      ]),
    ).toEqual([`2 ${unchecked}`, `3 ${unchecked}`, `5 ${unchecked}`]);
  });

  it("passes a tree root held by something other than the environment", () => {
    expect(
      addedSource([
        'import { join } from "node:path";',
        "const { env } = config;",
        'join(env.FACTORY_TREE_ROOT, "tools");',
        'join(config.process.env.FACTORY_TREE_ROOT, "tools");',
        'join(process.FACTORY_TREE_ROOT, "tools");',
        "const g = config;",
        'join(g.process.env.FACTORY_TREE_ROOT, "tools");',
        "let p;",
        "p = config;",
        'join(p.env.FACTORY_TREE_ROOT, "tools");',
        "const q = process && config;",
        'join(q.env.FACTORY_TREE_ROOT, "tools");',
        "const o = { own: process, other: config };",
        'join(o.other.env.FACTORY_TREE_ROOT, "tools");',
        'const f = (a, b) => join(b.env.FACTORY_TREE_ROOT, "tools");',
        "f(process, config);",
      ]),
    ).toEqual([]);
  });
});

describe("tree inputs lint beyond test sources", () => {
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
