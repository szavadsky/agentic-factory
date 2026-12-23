import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { CheckResult } from "../../src/core/checks/types.js";
import { parseSarifLog, sarifFindings } from "../../src/core/checks/sarif.js";
import { hostOs } from "../../src/core/os/index.js";
import { preexistingRed } from "../../src/kernel/baseline.js";
import { capGateOutput, newGateFailures } from "../../src/kernel/gates.js";
import { makeTmp } from "../helpers/tmp.js";
import { exportPathRewriter, producerDiagnostic } from "../../scripts/gates.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";

const PACKAGE_ROOT = path.join(import.meta.dir, "..", "..");
const GATES = path.join(PACKAGE_ROOT, "scripts", "gates.sh");
const GATES_TS = path.join(PACKAGE_ROOT, "scripts", "gates.ts");
// Bare `bash` on Windows is the WSL launcher, which strips backslashes from
// the script path and exits 127; `hostOs().shell("")` resolves Git's sh
// there, bash elsewhere. Spawn its executable with its spec env, script as
// argv not `-c`.
const GATE_SHELL = hostOs().shell("");

interface Run {
  code: number;
  output: string;
}

function run(
  cwd: string,
  cmd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Run {
  const result = spawnSync(cmd, args, { cwd, encoding: "utf8", env });
  return {
    code: result.status ?? -1,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

function gate(
  fixture: Pick<Fixture, "root">,
  id?: string,
  env?: NodeJS.ProcessEnv,
): Run {
  return run(
    fixture.root,
    GATE_SHELL.executable,
    [GATES, "pkg", ...(id ? [id] : [])],
    { ...process.env, ...GATE_SHELL.env, ...env },
  );
}

interface Fixture {
  root: string;
  pkg: string;
  /** The sibling file the fixture's package may not reach from the export. */
  marker: string;
}

/**
 * A fixture package that fails its typecheck, tests, format, lint and
 * schema-validation gates in place (a sibling marker exists) and passes them
 * in the export (the export drops that sibling): each gate fails only for
 * the tree it runs on.
 */
let fixture: Fixture;

beforeAll(() => {
  const root = makeTmp("gate-export-");
  const pkg = path.join(root, "pkg");
  const marker = `outside-${path.basename(root)}.txt`;
  fs.mkdirSync(path.join(pkg, "test"), { recursive: true });
  fs.mkdirSync(path.join(pkg, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(root, marker), "present\n");
  fs.writeFileSync(
    path.join(pkg, "package.json"),
    `${JSON.stringify({
      name: "gate-export-fixture",
      private: true,
      scripts: {
        typecheck: `test ! -e ../${marker}`,
        test: "bun test",
        "test:gate": "bun test",
        format: `test ! -e ../${marker}`,
        lint: `test ! -e ../${marker}`,
        "schema-validation": `test ! -e ../${marker}`,
      },
    })}\n`,
  );
  fs.writeFileSync(
    path.join(pkg, "test", "outside.test.ts"),
    [
      'import { expect, it } from "bun:test";',
      'import fs from "node:fs";',
      'import path from "node:path";',
      "",
      'it("reads a file beside the package", () => {',
      `  const outside = path.join(import.meta.dir, "..", "..", ${JSON.stringify(marker)});`,
      '  expect(fs.readFileSync(outside, "utf8")).toBe("present\\n");',
      "});",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(pkg, "scripts", "run-tests.ts"),
    [
      'import fs from "node:fs";',
      'import path from "node:path";',
      "",
      `const outside = path.join(import.meta.dir, "..", "..", ${JSON.stringify(marker)});`,
      "if (fs.existsSync(outside)) {",
      '  console.error("sibling marker present: " + outside);',
      "  process.exit(1);",
      "}",
      "",
    ].join("\n"),
  );
  fixture = { root, pkg, marker };
});

afterAll(() => {
  fs.rmSync(fixture.root, { recursive: true, force: true });
});

describe("package-only export gate", () => {
  registerPackageOnlyExportGatePart1();
  registerPackageOnlyExportGatePart2();
  registerPackageOnlyExportGatePart3();
  registerPackageOnlyExportGatePart4();
  registerPackageOnlyExportGatePart5();
  registerPackageOnlyExportGatePart6();
});

function registerPackageOnlyExportGatePart1(): void {
  it("runs typecheck on the export, not in the package's source tree", () => {
    expect(run(fixture.pkg, "bun", ["run", "typecheck"]).code).not.toBe(0);
    expect(gate(fixture, "typecheck").code).toBe(0);
  });

  it("fails the tests gate on a test reading outside the package", () => {
    expect(run(fixture.pkg, "bun", ["test"]).code).toBe(0);
    const exported = gate(fixture, "tests");
    expect(exported.code).not.toBe(0);
    expect(exported.output).toContain(fixture.marker);
    // The marker alone also matches the typecheck echo (`$ test ! -e ...`),
    // so pin bun's failure line for the outside read: a gates.sh that ran
    // typecheck in place instead of the export would exit non-zero with the
    // marker but without this line.
    expect(exported.output).toContain("(fail) reads a file beside the package");
    expect(exported.output).not.toContain("test ! -e");
  });

  it("keeps the gates separate: red tests do not fail the typecheck gate", () => {
    expect(gate(fixture, "typecheck").code).toBe(0);
    expect(gate(fixture, "tests").code).not.toBe(0);
  });

  it("runs every gate when no gate id is given", () => {
    const all = gate(fixture);
    expect(all.code).not.toBe(0);
    expect(all.output).toContain(fixture.marker);
  });

  it("runs the format, lint and schema-validation gates green in the export and red in place", () => {
    for (const id of ["format", "lint", "schema-validation"]) {
      expect(run(fixture.pkg, "bun", ["run", id]).code).not.toBe(0);
      expect(gate(fixture, id).code).toBe(0);
    }
  });

  it("accepts the schema gate as alias of schema-validation", () => {
    expect(gate(fixture, "schema").code).toBe(0);
  });

  it("runs the fast gate green in the export and red in place", () => {
    expect(
      run(fixture.pkg, "bun", ["scripts/run-tests.ts", "--suite", "fast"]).code,
    ).not.toBe(0);
    expect(gate(fixture, "fast").code).toBe(0);
  }, 180_000);
}

function registerPackageOnlyExportGatePart2(): void {
  it("rejects an unknown gate id before exporting", () => {
    const rejected = gate(fixture, "spot-check");
    expect(rejected.code).toBe(2);
    expect(rejected.output).toContain("unknown gate 'spot-check'");
  });
}

function registerPackageOnlyExportGatePart3(): void {
  it("passes a caller-provided FACTORY_REPO_ROOT through to the gate", () => {
    const root = makeTmp("gate-repo-root-");
    const pkg = path.join(root, "pkg");
    const elsewhere = path.join(root, "elsewhere");
    try {
      fs.mkdirSync(pkg, { recursive: true });
      fs.mkdirSync(elsewhere, { recursive: true });
      // Only `elsewhere` carries the marker the gate checks for, so the gate
      // can see which repo root it was pointed at.
      fs.writeFileSync(path.join(elsewhere, "schema-marker"), "ok\n");
      fs.writeFileSync(
        path.join(pkg, "package.json"),
        `${JSON.stringify({
          name: "gate-repo-root",
          private: true,
          scripts: {
            "schema-validation":
              'test -n "$FACTORY_REPO_ROOT" && test -f "$FACTORY_REPO_ROOT/schema-marker"',
          },
        })}\n`,
      );
      const baseEnv = { ...process.env };
      delete baseEnv.FACTORY_REPO_ROOT;
      const defaulted = spawnSync(
        GATE_SHELL.executable,
        [GATES, pkg, "schema-validation"],
        {
          cwd: root,
          encoding: "utf8",
          env: { ...baseEnv, ...GATE_SHELL.env },
        },
      );
      // Default: the invoking directory, which carries no marker.
      expect(defaulted.status).not.toBe(0);
      const honored = spawnSync(
        GATE_SHELL.executable,
        [GATES, pkg, "schema-validation"],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...baseEnv,
            ...GATE_SHELL.env,
            FACTORY_REPO_ROOT: elsewhere,
          },
        },
      );
      expect(honored.status).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerPackageOnlyExportGatePart4(): void {
  it("exports the tree under test to the gate", () => {
    const root = makeTmp("gate-tree-root-");
    const pkg = path.join(root, "pkg");
    const elsewhere = path.join(root, "elsewhere");
    try {
      fs.mkdirSync(pkg, { recursive: true });
      fs.mkdirSync(elsewhere, { recursive: true });
      fs.writeFileSync(
        path.join(pkg, "package.json"),
        `${JSON.stringify({
          name: "gate-tree-root",
          private: true,
          scripts: {
            "schema-validation": 'echo "tree-root:$FACTORY_TREE_ROOT"',
          },
        })}\n`,
      );
      const baseEnv = { ...process.env };
      delete baseEnv.FACTORY_TREE_ROOT;
      // The ambient TMPDIR may itself sit inside a checkout (a repo gate can
      // declare a worktree-relative TMPDIR), so stop git discovery at the
      // fixture: this case is the one where the invoking directory is not in
      // a repository.
      baseEnv.GIT_CEILING_DIRECTORIES = path.dirname(root);
      const defaulted = spawnSync(
        GATE_SHELL.executable,
        [GATES, pkg, "schema-validation"],
        {
          cwd: root,
          encoding: "utf8",
          env: { ...baseEnv, ...GATE_SHELL.env },
        },
      );
      // Default outside a git checkout: the invoking directory.
      expect(defaulted.status).toBe(0);
      expect(defaulted.stdout).toContain(`tree-root:${root}`);
      const honored = spawnSync(
        GATE_SHELL.executable,
        [GATES, pkg, "schema-validation"],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...baseEnv,
            ...GATE_SHELL.env,
            FACTORY_TREE_ROOT: elsewhere,
          },
        },
      );
      expect(honored.status).toBe(0);
      expect(honored.stdout).toContain(`tree-root:${elsewhere}`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerPackageOnlyExportGatePart5(): void {
  it.skipIf(process.platform === "win32")(
    "defaults the tree root to the git toplevel of the invoking directory",
    () => {
      const repo = createTmpRepo();
      try {
        const subdir = path.join(repo.dir, "nested", "deep");
        const pkg = path.join(repo.dir, "pkg");
        fs.mkdirSync(subdir, { recursive: true });
        fs.mkdirSync(pkg, { recursive: true });
        fs.writeFileSync(
          path.join(pkg, "package.json"),
          `${JSON.stringify({
            name: "gate-tree-toplevel",
            private: true,
            scripts: {
              "schema-validation": 'echo "tree-root:$FACTORY_TREE_ROOT"',
            },
          })}\n`,
        );
        const baseEnv = { ...process.env };
        delete baseEnv.FACTORY_TREE_ROOT;
        const result = spawnSync(
          GATE_SHELL.executable,
          [GATES, pkg, "schema-validation"],
          {
            cwd: subdir,
            encoding: "utf8",
            env: { ...baseEnv, ...GATE_SHELL.env },
          },
        );
        expect(result.status).toBe(0);
        expect(result.stdout).toContain(`tree-root:${repo.dir}`);
      } finally {
        repo.cleanup();
      }
    },
  );
}

function registerPackageOnlyExportGatePart6(): void {
  it("makes paths under relocated exports package-relative before matching identity", () => {
    const root = makeTmp("gate-export-relative-");
    const pkg = path.join(root, "pkg");
    const tmpA = path.join(root, "tmp-a");
    const tmpB = path.join(root, "tmp-b");
    try {
      fs.mkdirSync(pkg, { recursive: true });
      fs.mkdirSync(tmpA, { recursive: true });
      fs.mkdirSync(tmpB, { recursive: true });
      fs.writeFileSync(
        path.join(pkg, "package.json"),
        `${JSON.stringify({
          name: "gate-export-relative",
          private: true,
          scripts: { format: "bun emit.mjs" },
        })}\n`,
      );
      fs.writeFileSync(
        path.join(pkg, "emit.mjs"),
        [
          'import path from "node:path";',
          'const nested = path.join(process.cwd(), "src", "nested", "a.ts");',
          'const esc = "\\x1b[31m";',
          'console.log(nested + ":7: error: shared");',
          'console.log(esc + nested + ":7: error: shared");',
          "console.log(JSON.stringify({ file: nested, dir: process.cwd() }));",
          "process.exit(1);",
          "",
        ].join("\n"),
      );
      const runExport = (tmpDir: string) =>
        run(root, process.execPath, [GATES_TS, pkg, "format"], {
          ...process.env,
          TMPDIR: tmpDir,
        });
      const first = runExport(tmpA);
      const second = runExport(tmpB);
      expect(first.code).toBe(1);
      expect(second.code).toBe(1);
      const relative = `${path.join("src", "nested", "a.ts")}:7: error: shared`;
      expect(first.output).toContain(relative);
      expect(second.output).toContain(relative);
      expect(first.output).not.toContain("factory-gates.");
      expect(second.output).not.toContain("factory-gates.");
      const checkFor = (output: string): CheckResult => {
        const capped = capGateOutput(output, []);
        return {
          name: "format",
          ok: false,
          summary: "exit 1",
          output: capped.output,
          fingerprint: "format",
          details: { roots: [], findingSource: "log" },
        };
      };
      const baseCheck = checkFor(first.output);
      const taskCheck = checkFor(second.output);
      expect(
        newGateFailures(
          [taskCheck],
          preexistingRed({
            commit: "base",
            ok: false,
            checks: [baseCheck],
          }),
        ),
      ).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);

  it("rewrites absolute export paths in the SARIF report written to FACTORY_SARIF_PATH", () => {
    const root = makeTmp("gate-export-sarif-");
    const pkg = path.join(root, "pkg");
    const tmpDir = path.join(root, "tmp");
    const reportFile = path.join(root, "reports", "format.sarif.json");
    try {
      fs.mkdirSync(pkg, { recursive: true });
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.writeFileSync(
        path.join(pkg, "package.json"),
        `${JSON.stringify({
          name: "gate-export-sarif",
          private: true,
          scripts: { format: "bun emit.mjs" },
        })}\n`,
      );
      fs.writeFileSync(
        path.join(pkg, "emit.mjs"),
        [
          'import fs from "node:fs";',
          'import path from "node:path";',
          'const uri = path.join(process.cwd(), "src", "bad.ts").replaceAll("\\\\", "/");',
          "const reportFile = process.env.FACTORY_SARIF_PATH;",
          'const report = { version: "2.1.0", runs: [{ tool: { driver: { name: "biome", rules: [{ id: "format" }] } }, results: [{ ruleId: "format", level: "error", message: { text: "Formatter would have printed the following content for src/bad.ts" }, locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: 1 } } }] }] }] };',
          "fs.mkdirSync(path.dirname(reportFile), { recursive: true });",
          "fs.writeFileSync(reportFile, JSON.stringify(report));",
          "process.exit(1);",
          "",
        ].join("\n"),
      );
      const result = run(root, process.execPath, [GATES_TS, pkg, "format"], {
        ...process.env,
        TMPDIR: tmpDir,
        FACTORY_SARIF_PATH: reportFile,
      });
      expect(result.code).toBe(1);
      expect(fs.existsSync(reportFile)).toBe(true);
      const reportText = fs.readFileSync(reportFile, "utf8");
      expect(reportText).not.toContain("factory-gates.");
      const findings = sarifFindings("format", parseSarifLog(reportText), pkg);
      expect(findings).toMatchObject([
        { tool: "biome", file: "src/bad.ts", rule: "format" },
      ]);
      expect(findings.map((finding) => finding.file)).toEqual(["src/bad.ts"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);

  it("rewrites fresh export paths in producer diagnostics", () => {
    const root = makeTmp("gate-producer-diag-");
    const exportDir = fs.mkdtempSync(path.join(root, "factory-gates."));
    try {
      const rewrite = exportPathRewriter(exportDir);
      const cleanup = producerDiagnostic(
        rewrite,
        `could not remove ${exportDir}: EBUSY ... '${path.join(exportDir, "src", "a.ts")}'`,
      );
      const exported = producerDiagnostic(
        rewrite,
        `could not export ${root}: EACCES ... '${path.join(exportDir, "src", "a.ts")}'`,
      );
      expect(cleanup).not.toContain("factory-gates.");
      expect(exported).not.toContain("factory-gates.");
      expect(cleanup).toContain("could not remove .:");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
