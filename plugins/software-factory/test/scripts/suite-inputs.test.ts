import { describe, expect, it } from "bun:test";
import {
  declaredReadsProblems,
  suiteDependencies,
} from "../../scripts/suite-inputs.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";

/** A package of `files`, its manifest declaring `reads`. */
function packageOf(
  files: Record<string, string>,
  reads: Record<string, string[]> = {},
): string {
  const pkg = makeTmp("suite-inputs-");
  for (const runner of ["scripts/run-tests.ts", "scripts/run-tests-cached.ts"])
    writeTmpFile(pkg, runner, "");
  writeTmpFile(
    pkg,
    "config/test-suites.json",
    JSON.stringify({ suites: [], reads }),
  );
  for (const [file, content] of Object.entries(files)) {
    writeTmpFile(pkg, file, content);
  }
  return pkg;
}

const SUITE = ["test/a.test.ts"];

describe("suiteDependencies", () => {
  it("follows imports, re-exports and literal dynamic imports, and leaves out what nothing loads", () => {
    const pkg = packageOf({
      "test/a.test.ts": `import { a } from "../src/a.js";\nawait import("../src/lazy.js");\nimport type { T } from "../src/types-only.js";\n`,
      "test/b.test.ts": `import "../src/other.js";\n`,
      "src/a.ts": `export * from "./deep.js";\nimport view from "./view.js";\n`,
      "src/deep.ts": `import data from "./data.json";\n`,
      "src/data.json": "{}",
      "src/view.tsx": "export default () => <b />;\n",
      "src/lazy.ts": "export {};\n",
      "src/types-only.ts": "export type T = 1;\n",
      "src/other.ts": "export {};\n",
    });

    const { inputs } = suiteDependencies(pkg, SUITE);

    expect(inputs).toEqual(
      expect.arrayContaining([
        "test/a.test.ts",
        "src/a.ts",
        "src/deep.ts",
        "src/data.json",
        "src/view.tsx",
        "src/lazy.ts",
      ]),
    );
    for (const outside of [
      "test/b.test.ts",
      "src/other.ts",
      "src/types-only.ts",
      "config/test-suites.json",
    ]) {
      expect(inputs).not.toContain(outside);
    }
  });

  it("keys shared helpers, setup and kernel assets that no file imports, with what they import", () => {
    const pkg = packageOf({
      "test/a.test.ts": "",
      "test/helpers/stub.ts": `import "../../src/stubbed.js";\n`,
      "test/helpers/stub.test.ts": `import "../../src/helper-tested.js";\n`,
      "test/setup/guard.ts": "",
      "src/stubbed.ts": "",
      "src/helper-tested.ts": "",
      "config/process.yaml": "",
    });

    const { inputs } = suiteDependencies(pkg, SUITE);

    expect(inputs).toEqual(
      expect.arrayContaining([
        "test/helpers/stub.ts",
        "test/setup/guard.ts",
        "src/stubbed.ts",
        "config/process.yaml",
        "prompts/**",
        "schemas/**",
        "test/fixtures/**",
        "bun.lock",
      ]),
    );
    expect(inputs).not.toContain("test/helpers/stub.test.ts");
    expect(inputs).not.toContain("src/helper-tested.ts");
  });

  it("carries a declared read, and what that read loads, only for a suite holding the reader", () => {
    const pkg = packageOf(
      {
        "test/a.test.ts": `import "../src/spawner.js";\n`,
        "test/b.test.ts": "",
        "src/spawner.ts": "",
        "scripts/worker.ts": `import "../src/worked.js";\n`,
        "src/worked.ts": "",
        "docs/a.md": "",
      },
      {
        "src/spawner.ts": ["scripts/worker.ts"],
        "src/worked.ts": ["docs/**"],
      },
    );

    const held = suiteDependencies(pkg, SUITE).inputs;
    const absent = suiteDependencies(pkg, ["test/b.test.ts"]).inputs;

    for (const read of ["scripts/worker.ts", "src/worked.ts", "docs/**"]) {
      expect(held).toContain(read);
      expect(absent).not.toContain(read);
    }
  });

  it("reads only the tree inputs its treeFile calls and declarations name", () => {
    const pkg = packageOf(
      {
        "test/a.test.ts": `import { run } from "./run.js";\n// treeFile(".gitignore")\n`,
        "test/run.ts": "export const run = treeFile(`bootstrap/run.sh`);\n",
        "test/b.test.ts": `import "../src/sibling.js";\n`,
        "test/c.test.ts": "",
        "src/sibling.ts": "",
      },
      { "src/sibling.ts": ["plugins/self-improve"] },
    );

    expect(suiteDependencies(pkg, SUITE).treeInputs).toEqual(["bootstrap"]);
    expect(suiteDependencies(pkg, ["test/b.test.ts"]).treeInputs).toEqual([
      "plugins/self-improve",
    ]);
    expect(suiteDependencies(pkg, ["test/c.test.ts"]).treeInputs).toEqual([]);
  });

  it("keys a missing import once it is written, and does not fail on a file that does not parse", () => {
    const pkg = packageOf({
      "test/a.test.ts": `import "../src/broken.js";\nimport "../src/later.js";\n`,
      "src/broken.ts": "import {",
    });

    const before = suiteDependencies(pkg, SUITE).inputs;
    expect(before).toContain("src/broken.ts");
    expect(before).not.toContain("src/later.ts");

    writeTmpFile(pkg, "src/later.ts", "");
    expect(suiteDependencies(pkg, SUITE).inputs).toContain("src/later.ts");
  });
});

describe("declaredReadsProblems", () => {
  it("names a reader that is gone and a glob that matches nothing", () => {
    const pkg = packageOf(
      { "src/a.ts": "", "docs/a.md": "" },
      {
        "src/a.ts": ["docs/**", "plugins/self-improve", "assets/*.txt"],
        "src/gone.ts": ["docs/a.md"],
      },
    );

    expect(declaredReadsProblems(pkg)).toEqual([
      "reads: src/a.ts declares assets/*.txt, which matches no file",
      "reads: src/gone.ts names no file",
    ]);
  });
});
