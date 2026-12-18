import { spawnSync } from "node:child_process";
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { runFormatGate } from "../../scripts/format-gate.js";
import { exportPathRewriter, rewriteGateReport } from "../../scripts/gates.js";
import { makeTmp } from "../helpers/tmp.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";

const PACKAGE = path.join(import.meta.dir, "..", "..");

/** The installed biome binary of this package; the fixture stub forwards to it. */
function realBiome(): string {
  const resolved = hostOs().packageBinary(
    path.join(PACKAGE, "node_modules", ".bin"),
    "biome",
  );
  if (resolved === undefined) {
    throw new Error("biome is not installed; run bun install");
  }
  return resolved;
}

let cachedBiomeVersion: string | undefined;

/** The installed CLI's version, for a fixture schema string that matches it. */
function biomeVersion(): string {
  if (cachedBiomeVersion !== undefined) return cachedBiomeVersion;
  const result = spawnSync(realBiome(), ["--version"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const match = /(\d+\.\d+\.\d+)/.exec(result.stdout ?? "");
  if (!match) throw new Error(`biome --version printed ${result.stdout}`);
  cachedBiomeVersion = match[1]!;
  return cachedBiomeVersion;
}

/** A fixture package root biome can format, with `files` planted under src/. */
function fixture(
  files: Record<string, string>,
  options: { stubBiome?: boolean; config?: string } = {},
): string {
  const root = makeTmp("format-gate-");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "biome.json"),
    options.config ??
      `{
  "$schema": "https://biomejs.dev/schemas/${biomeVersion()}/schema.json",
  "files": {
    "ignoreUnknown": true,
    "includes": ["src/**"]
  },
  "formatter": {
    "enabled": true,
    "indentStyle": "space",
    "indentWidth": 2
  },
  "javascript": {
    "formatter": {
      "quoteStyle": "double"
    }
  }
}
`,
  );
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, "src", name), content);
  }
  if (options.stubBiome ?? true) {
    writeStubExecutable(
      path.join(root, "node_modules", ".bin"),
      "biome",
      [
        'import { spawnSync } from "node:child_process";',
        `const result = spawnSync(${JSON.stringify(realBiome())}, process.argv.slice(2), { stdio: "inherit", windowsHide: true });`,
        "process.exit(result.status ?? 1);",
      ].join("\n"),
    );
  }
  return root;
}

interface SarifResult {
  locations?: Array<{
    physicalLocation?: { artifactLocation?: { uri?: string } };
  }>;
}

/** The file URIs a SARIF report names, in result order. */
function sarifFiles(reportFile: string): string[] {
  const log = JSON.parse(fs.readFileSync(reportFile, "utf8")) as {
    runs: Array<{ results?: SarifResult[] }>;
  };
  return (log.runs[0]?.results ?? []).flatMap((result) =>
    (result.locations ?? []).flatMap((location) => {
      const uri = location.physicalLocation?.artifactLocation?.uri;
      return uri ? [uri] : [];
    }),
  );
}

describe("format gate report", () => {
  it("names content and CRLF-only violations, not clean files", () => {
    const root = fixture({
      "bad.ts": "const x={a:1};\n",
      "crlf.ts": "const y = 1;\r\n",
      "ok.ts": "const z = 1;\n",
    });
    try {
      const reportFile = path.join(root, "out", "format.sarif.json");
      const result = runFormatGate(root, reportFile);
      expect(result.code).toBe(1);
      const files = sarifFiles(reportFile);
      expect(files.some((file) => file.endsWith("src/bad.ts"))).toBe(true);
      expect(files.some((file) => file.endsWith("src/crlf.ts"))).toBe(true);
      expect(files.some((file) => file.endsWith("src/ok.ts"))).toBe(false);
      // The console keeps biome's short summary, not the formatted diffs the
      // report just named: those are what a capture cap would drop.
      expect(result.output).not.toContain("Formatter would have printed");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);

  it("writes the report to FACTORY_SARIF_PATH when run as a script", () => {
    const root = fixture({
      "bad.ts": "const x={a:1};\n",
      "ok.ts": "const z = 1;\n",
    });
    try {
      const reportFile = path.join(root, "out", "format.sarif.json");
      const script = path.join(PACKAGE, "scripts", "format-gate.ts");
      const result = spawnSync(process.execPath, [script, root], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, FACTORY_SARIF_PATH: reportFile },
        windowsHide: true,
      });
      expect(result.status).toBe(1);
      expect(fs.existsSync(reportFile)).toBe(true);
      const files = sarifFiles(reportFile);
      expect(files.some((file) => file.endsWith("src/bad.ts"))).toBe(true);
      expect(files.some((file) => file.endsWith("src/ok.ts"))).toBe(false);
      expect(`${result.stdout ?? ""}${result.stderr ?? ""}`).not.toContain(
        "Formatter would have printed",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);

  it("passes a clean LF tree with an empty report and no schema noise", () => {
    const root = fixture({ "ok.ts": "const z = 1;\n" });
    try {
      const reportFile = path.join(root, "out", "format.sarif.json");
      const result = runFormatGate(root, reportFile);
      expect(result.code).toBe(0);
      expect(sarifFiles(reportFile)).toEqual([]);
      expect(result.output).not.toContain("schema version");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);

  it("leaves no report when biome cannot start on a broken config", () => {
    const root = fixture(
      { "ok.ts": "const z = 1;\n" },
      { config: "{ invalid json\n" },
    );
    try {
      const reportFile = path.join(root, "out", "format.sarif.json");
      fs.mkdirSync(path.dirname(reportFile), { recursive: true });
      fs.writeFileSync(reportFile, "stale report\n");
      const result = runFormatGate(root, reportFile);
      expect(result.code).not.toBe(0);
      expect(fs.existsSync(reportFile)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);

  it("is a start failure with no report when biome is not installed", () => {
    const root = fixture({ "ok.ts": "const z = 1;\n" }, { stubBiome: false });
    try {
      const reportFile = path.join(root, "out", "format.sarif.json");
      const result = runFormatGate(root, reportFile);
      expect(result.code).toBe(127);
      expect(result.output).toContain("biome is not installed");
      expect(fs.existsSync(reportFile)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);
});

describe("gates report rewrite", () => {
  it("rewrites export paths in a report to package-relative paths", () => {
    const root = makeTmp("gates-report-");
    try {
      const reportFile = path.join(root, "format.sarif.json");
      const written = JSON.stringify({
        runs: [
          {
            results: [
              {
                locations: [
                  {
                    physicalLocation: {
                      artifactLocation: {
                        uri: `${root.replaceAll("\\", "/")}/src/bad.ts`,
                      },
                    },
                  },
                ],
              },
            ],
          },
        ],
      });
      fs.writeFileSync(reportFile, written);
      rewriteGateReport(exportPathRewriter(root), reportFile);
      expect(sarifFiles(reportFile)).toEqual(["src/bad.ts"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves an absent report absent", () => {
    const root = makeTmp("gates-report-absent-");
    try {
      const reportFile = path.join(root, "missing.sarif.json");
      rewriteGateReport(exportPathRewriter(root), reportFile);
      expect(fs.existsSync(reportFile)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
