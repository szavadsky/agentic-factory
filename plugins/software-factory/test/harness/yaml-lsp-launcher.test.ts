import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { resolveYamlLspLaunch } from "../../src/harness/lsp/yaml-server.js";
import { makeTmp } from "../helpers/tmp.js";

const SPEC = "yaml-language-server@2.0.0";

function localPackage(root: string, version: string): string {
  const packageDir = path.join(root, "node_modules", "yaml-language-server");
  fs.mkdirSync(path.join(packageDir, "bin"), { recursive: true });
  fs.writeFileSync(
    path.join(packageDir, "package.json"),
    JSON.stringify({ name: "yaml-language-server", version }),
  );
  const bin = path.join(packageDir, "bin", "yaml-language-server");
  fs.writeFileSync(
    bin,
    "console.log(JSON.stringify({ argv: process.argv.slice(2) }));\n",
  );
  return bin;
}

function executable(dir: string, name: string): string {
  const file =
    process.platform === "win32"
      ? path.join(dir, `${name}.exe`)
      : path.join(dir, name);
  fs.writeFileSync(file, "binary\n", { mode: 0o755 });
  return file;
}

describe("portable YAML LSP launcher", () => {
  it("prefers a matching local package and runs it through Bun", () => {
    const root = makeTmp("yaml-launcher-local-");
    try {
      const cwd = path.join(root, "worktree");
      fs.mkdirSync(cwd, { recursive: true });
      const bin = localPackage(cwd, "2.0.0");
      const launch = resolveYamlLspLaunch({
        spec: SPEC,
        packageArgs: ["--stdio"],
        cwd,
        pathEnv: "",
        scriptDir: cwd,
        tmpDir: path.join(root, "tmp"),
      });
      expect(launch).toEqual({
        command: process.execPath,
        args: [bin, "--stdio"],
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("prefers a provisioned executable on PATH", () => {
    const root = makeTmp("yaml-launcher-path-");
    try {
      const binDir = path.join(root, "bin");
      fs.mkdirSync(binDir, { recursive: true });
      const provisioned = executable(binDir, "yaml-language-server");
      const cwd = path.join(root, "worktree");
      fs.mkdirSync(cwd, { recursive: true });
      localPackage(cwd, "2.0.0");
      const launch = resolveYamlLspLaunch({
        spec: SPEC,
        packageArgs: ["--stdio"],
        cwd,
        pathEnv: binDir,
        scriptDir: cwd,
        tmpDir: path.join(root, "tmp"),
      });
      expect(launch).toEqual({
        command: provisioned,
        args: ["--stdio"],
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls back to bun x with a writable temp cache when uncached", () => {
    const root = makeTmp("yaml-launcher-fallback-");
    try {
      const cwd = path.join(root, "worktree");
      const tmpDir = path.join(root, "tmp");
      fs.mkdirSync(cwd, { recursive: true });
      localPackage(cwd, "1.0.0");
      const launch = resolveYamlLspLaunch({
        spec: SPEC,
        packageArgs: ["--stdio"],
        cwd,
        pathEnv: "",
        scriptDir: cwd,
        tmpDir,
      });
      expect(launch.command).toBe(process.execPath);
      expect(launch.args).toEqual(["x", "--bun", SPEC, "--stdio"]);
      const home = launch.env?.HOME;
      const cache = launch.env?.BUN_INSTALL_CACHE_DIR;
      expect(home?.startsWith(path.resolve(tmpDir))).toBe(true);
      expect(cache?.startsWith(path.resolve(tmpDir))).toBe(true);
      expect(launch.env?.TMPDIR?.startsWith(path.resolve(tmpDir))).toBe(true);
      expect(launch.env?.TMP?.startsWith(path.resolve(tmpDir))).toBe(true);
      expect(launch.env?.TEMP?.startsWith(path.resolve(tmpDir))).toBe(true);
      expect(launch.env?.BUN_TMPDIR?.startsWith(path.resolve(tmpDir))).toBe(
        true,
      );
      expect(fs.existsSync(cache ?? "")).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("launches a provisioned local server when the home cache is unwritable", async () => {
    const root = makeTmp("yaml-launcher-readonly-");
    try {
      const cwd = path.join(root, "worktree");
      fs.mkdirSync(cwd, { recursive: true });
      localPackage(cwd, "2.0.0");
      const homeBlocker = path.join(root, "home-is-a-file");
      fs.writeFileSync(homeBlocker, "not a directory\n");
      const launcher = path.join(
        import.meta.dir,
        "..",
        "..",
        "src",
        "harness",
        "lsp",
        "yaml-server.ts",
      );
      const proc = Bun.spawn([process.execPath, launcher, SPEC, "--stdio"], {
        cwd,
        env: {
          ...process.env,
          HOME: homeBlocker,
          USERPROFILE: homeBlocker,
          BUN_INSTALL: path.join(homeBlocker, ".bun"),
          BUN_INSTALL_CACHE_DIR: path.join(
            homeBlocker,
            ".bun",
            "install",
            "cache",
          ),
        },
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(err).toBe("");
      expect(code).toBe(0);
      expect(JSON.parse(out)).toEqual({ argv: ["--stdio"] });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
