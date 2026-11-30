import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { suiteInputs } from "../../scripts/suite-inputs.js";
import { makeTmp } from "../helpers/tmp.js";

function write(pkg: string, files: Record<string, string>): void {
  const withRunner = { "scripts/run-tests.ts": "export {};", ...files };
  for (const [file, content] of Object.entries(withRunner)) {
    fs.mkdirSync(path.dirname(path.join(pkg, file)), { recursive: true });
    fs.writeFileSync(path.join(pkg, file), content);
  }
}

function suite(files: string[]) {
  return { name: "s", description: "s behaviour", files };
}

describe("suiteInputs", () => {
  it("follows static, re-exported and literal dynamic imports, not unrelated files", () => {
    const pkg = makeTmp("suite-inputs-");
    write(pkg, {
      "test/a.test.ts": `import { a } from "../src/a.js";\nawait import("../src/dyn.js");\nexport * from "../src/star.js";\nimport "node:fs";`,
      "src/a.ts": `import { b } from "./sub";\nexport const a = b;`,
      "src/sub/index.ts": `export const b = 1;`,
      "src/dyn.ts": `export {};`,
      "src/star.ts": `export {};`,
      "src/data.json": `{}`,
      "src/unrelated.ts": `export {};`,
    });
    const { inputs, wide } = suiteInputs(pkg, suite(["test/a.test.ts"]));
    expect(wide).toBe(false);
    expect(inputs).toEqual(
      expect.arrayContaining([
        "test/a.test.ts",
        "src/a.ts",
        "src/sub/index.ts",
        "src/dyn.ts",
        "src/star.ts",
        "scripts/run-tests.ts",
        "bun.lock",
        "test/helpers/**",
      ]),
    );
    expect(inputs).not.toContain("src/unrelated.ts");
    expect(inputs).toContain("!.turbo/**");
  });

  it("follows an entry file a test spawns by path or joined segments", () => {
    const pkg = makeTmp("suite-inputs-");
    write(pkg, {
      "test/a.test.ts": `const bin = path.join(ROOT, "bin", "factory.ts");\nBun.spawn(["bun", "scripts/tool.ts"]);`,
      "bin/factory.ts": `import "../src/cli.js";`,
      "src/cli.ts": `export {};`,
      "scripts/tool.ts": `import "../src/tool-dep.js";`,
      "scripts/other.ts": `export {};`,
      "src/tool-dep.ts": `export {};`,
      "src/unrelated.ts": `export {};`,
    });
    const { inputs } = suiteInputs(pkg, suite(["test/a.test.ts"]));
    expect(inputs).toEqual(
      expect.arrayContaining([
        "bin/factory.ts",
        "src/cli.ts",
        "scripts/tool.ts",
        "src/tool-dep.ts",
      ]),
    );
    expect(inputs).not.toContain("scripts/other.ts");
    expect(inputs).not.toContain("src/unrelated.ts");
  });

  it("takes every source tree when a test spawns the gates entry", () => {
    const pkg = makeTmp("suite-inputs-");
    write(pkg, {
      "test/spawns.test.ts": `const GATES = path.join(ROOT, "scripts", "gates.sh");\nspawnSync("bash", [GATES, "tests"]);`,
      "test/mentions.test.ts": `const text = "scripts/gates.sh";\nspawnSync("actionlint", [file]);`,
      "scripts/gates.sh": `exec bun gates.ts`,
    });
    expect(suiteInputs(pkg, suite(["test/spawns.test.ts"]))).toMatchObject({
      wide: true,
      inputs: expect.arrayContaining(["src/**", "bin/**", "scripts/**"]),
    });
    expect(suiteInputs(pkg, suite(["test/mentions.test.ts"])).wide).toBe(false);
  });

  it("does not read a gates spawn quoted inside a template literal as a spawn", () => {
    const pkg = makeTmp("suite-inputs-");
    const quoted = [
      "const fixture = `",
      '  const GATES = path.join(ROOT, "scripts", "gates.sh");',
      '  spawnSync("bash", [GATES, "tests"]);',
      "`;",
      'spawnSync("git", ["status"]);',
    ].join("\n");
    write(pkg, {
      "test/quotes.test.ts": quoted,
      "scripts/gates.sh": `exec bun gates.ts`,
    });
    const { inputs, wide } = suiteInputs(pkg, suite(["test/quotes.test.ts"]));
    expect(wide).toBe(false);
    expect(inputs).not.toContain("src/**");
  });
});
