import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createOs, hostOs } from "../../src/core/os/index.js";
import type { HostPlatform } from "../../src/core/os/types.js";
import {
  loadQuarantine,
  quarantineProblems,
} from "../../scripts/test-quarantine.js";
import type { QuarantineEntry } from "../../scripts/test-quarantine-types.js";
import { primitives } from "../core/os-test-helpers.js";
import { linkDir } from "../helpers/dir-link.js";
import { makeTmp } from "../helpers/tmp.js";

const REAL = path.resolve(import.meta.dir, "../..");
const CHECK = path.join(REAL, "scripts/check-test-suites.ts");
const FILES = ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"];

/** A fixture package: suite `fast` owns a/b/c, every one green. */
function fixturePackage(
  quarantine: Record<HostPlatform, QuarantineEntry[]>,
): string {
  const pkg = makeTmp("quarantine-pkg-");
  fs.mkdirSync(path.join(pkg, "config"), { recursive: true });
  fs.mkdirSync(path.join(pkg, "test"), { recursive: true });
  fs.writeFileSync(
    path.join(pkg, "config/test-suites.json"),
    JSON.stringify({
      suites: [
        {
          name: "fast",
          description: "quarantine fixture suite",
          hangBoundSec: 60,
          files: FILES,
        },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(pkg, "config/test-quarantine.json"),
    JSON.stringify(quarantine),
  );
  for (const file of FILES) {
    const marker = path.basename(file, ".test.ts");
    fs.writeFileSync(
      path.join(pkg, file),
      [
        'import { expect, it } from "bun:test";',
        "",
        `it("${marker} passes", () => {`,
        "  expect(1).toBe(1);",
        "});",
        "",
      ].join("\n"),
    );
  }
  return pkg;
}

/** The fixture package carrying the real runner, like the cached tests. */
function runnerPackage(
  quarantine: Record<HostPlatform, QuarantineEntry[]>,
): string {
  const pkg = fixturePackage(quarantine);
  for (const dir of ["scripts", "src", "schemas"]) {
    fs.cpSync(path.join(REAL, dir), path.join(pkg, dir), { recursive: true });
  }
  for (const file of ["package.json", "bun.lock"]) {
    fs.copyFileSync(path.join(REAL, file), path.join(pkg, file));
  }
  linkDir(path.join(REAL, "node_modules"), path.join(pkg, "node_modules"));
  return pkg;
}

function emptyQuarantine(): Record<HostPlatform, QuarantineEntry[]> {
  return { linux: [], darwin: [], windows: [] };
}

describe("Os.platform", () => {
  it("names the platform each driver implements", () => {
    expect(createOs("linux", primitives()).platform).toBe("linux");
    expect(createOs("darwin", primitives()).platform).toBe("darwin");
    expect(createOs("win32", primitives()).platform).toBe("windows");
  });
});

describe("test quarantine validation", () => {
  it("flags duplicates and empty reason or owner", () => {
    const problems = quarantineProblems(
      {
        linux: [],
        darwin: [],
        windows: [
          { file: "test/a.test.ts", reason: "", owner: "" },
          {
            file: "test/a.test.ts",
            reason: "again",
            owner: "quarantine-fixture",
          },
        ],
      },
      [
        {
          name: "fast",
          description: "fixture",
          hangBoundSec: 60,
          files: ["test/a.test.ts"],
        },
      ],
      ["test/a.test.ts"],
    );
    expect(problems.some((problem) => problem.includes("duplicate"))).toBe(
      true,
    );
    expect(problems.some((problem) => problem.includes("no reason"))).toBe(
      true,
    );
    expect(problems.some((problem) => problem.includes("no owner"))).toBe(true);
  });

  it("reads a missing manifest as no quarantine", () => {
    expect(loadQuarantine(makeTmp("quarantine-empty-"))).toEqual({
      linux: [],
      darwin: [],
      windows: [],
    });
  });

  it("check-test-suites rejects an entry naming a file outside the suites", () => {
    const quarantine = emptyQuarantine();
    quarantine.windows = [
      {
        file: "test/ghost.test.ts",
        reason: "fixture ghost",
        owner: "quarantine-fixture",
      },
    ];
    const pkg = fixturePackage(quarantine);
    const result = spawnSync(process.execPath, [CHECK, pkg], {
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("test/ghost.test.ts");
    expect(output).toContain("is not a test file");
  });
});

describe("tests gate runner quarantine", () => {
  function runGate(pkg: string, args: string[]) {
    const junit = path.join(makeTmp("quarantine-junit-"), "junit.xml");
    const env = { ...process.env };
    delete env.FACTORY_TEST_SLOT_HELD;
    delete env.FACTORY_TEST_SLOT_RUNNER;
    delete env.FACTORY_GATE_CPUS;
    env.FACTORY_TEST_SLOT_DIR = path.join(
      makeTmp("quarantine-slots-"),
      "slots",
    );
    env.FACTORY_JUNIT_PATH = junit;
    const result = spawnSync(
      process.execPath,
      ["scripts/run-tests.ts", ...args],
      { cwd: pkg, encoding: "utf8", env },
    );
    return { junit, result };
  }

  it("omits host's quarantined file only, for `--suite fast` and no-args", () => {
    const host = hostOs().platform;
    const other: HostPlatform = host === "windows" ? "linux" : "windows";
    const quarantine = emptyQuarantine();
    // Manifest entries use POSIX separators ("test/b.test.ts"), while on
    // Windows the discovered test paths use `\` separators. Matching must
    // normalize separators, or the host-quarantined file would leak into
    // the Windows run (and the other platform's entry could be wrongly
    // omitted). Keeping the POSIX form here exercises that regression on
    // Windows hosts, through both entry points below.
    quarantine[host] = [
      {
        file: "test/b.test.ts",
        reason: "fixture quarantine",
        owner: "quarantine-fixture",
      },
    ];
    quarantine[other] = [
      {
        file: "test/c.test.ts",
        reason: "fixture other platform",
        owner: "quarantine-fixture",
      },
    ];
    const pkg = runnerPackage(quarantine);
    for (const args of [
      ["--suite", "fast"],
      [], // unfocused package sweep (no args)
    ] as string[][]) {
      const { junit, result } = runGate(pkg, args);
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      if (result.status !== 0) {
        throw new Error(
          `runner with args ${JSON.stringify(args)} exited ${result.status}:\n${output}`,
        );
      }
      expect(result.status).toBe(0);
      expect(output).toContain(`tests gate: quarantined on ${host}: 1 file(s)`);
      const xml = fs.readFileSync(junit, "utf8");
      expect(xml).toContain("a.test.ts");
      expect(xml).toContain("c.test.ts");
      expect(xml).not.toContain("b.test.ts");
    }
  });
});
