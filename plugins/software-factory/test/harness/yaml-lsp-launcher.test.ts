import { describe, expect, it, setDefaultTimeout } from "bun:test";
import type { Subprocess } from "bun";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { resolveYamlLspLaunch } from "../../src/harness/lsp/yaml-server.js";
import { makeTmp } from "../helpers/tmp.js";

setDefaultTimeout(60_000);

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

function isolatedBunEnv(
  home: string,
  launchEnv: Record<string, string> | undefined,
): Record<string, string> {
  const env: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
  };
  if (process.env.PATH !== undefined) {
    env.PATH = process.env.PATH;
  }
  if (process.platform === "win32") {
    const root = path.parse(home).root;
    const drive = root.replace(/[\\/]+$/, "");
    env.HOMEDRIVE = drive;
    env.HOMEPATH = home.slice(drive.length);
    env.APPDATA = path.join(home, "AppData", "Roaming");
    env.LOCALAPPDATA = path.join(home, "AppData", "Local");
    for (const key of [
      "SystemRoot",
      "windir",
      "ComSpec",
      "PATHEXT",
      "SystemDrive",
      "NUMBER_OF_PROCESSORS",
      "PROCESSOR_ARCHITECTURE",
      "OS",
    ] as const) {
      const value = process.env[key];
      if (value !== undefined) {
        env[key] = value;
      }
    }
  }
  return { ...env, ...(launchEnv ?? {}) };
}

function fallbackLaunch(
  root: string,
  tmpDir: string,
): ReturnType<typeof resolveYamlLspLaunch> {
  const cwd = path.join(root, "worktree");
  fs.mkdirSync(cwd, { recursive: true });
  localPackage(cwd, "1.0.0");
  return resolveYamlLspLaunch({
    spec: SPEC,
    packageArgs: ["--stdio"],
    cwd,
    pathEnv: "",
    scriptDir: cwd,
    tmpDir,
  });
}

function assertPrivateDirectory(dir: string): void {
  const stat = fs.lstatSync(dir);
  expect(stat.isDirectory()).toBe(true);
  expect(stat.isSymbolicLink()).toBe(false);
  expect(path.basename(dir).startsWith("factory-yaml-lsp-")).toBe(true);
  if (process.platform !== "win32") {
    expect(stat.mode & 0o077).toBe(0);
  }
}

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

function fakeServerTarball(): Buffer {
  const packageJson = JSON.stringify({
    name: "yaml-language-server",
    version: "2.0.0",
    bin: { "yaml-language-server": "bin/yaml-language-server.js" },
  });
  const script = `#!/usr/bin/env node\nconsole.log(JSON.stringify({ marker: "fallback-ok", argv: process.argv.slice(2), home: process.env.HOME ?? null }));\n`;
  const files: readonly (readonly [string, string])[] = [
    ["package/package.json", packageJson],
    ["package/bin/yaml-language-server.js", script],
  ];
  const chunks: Buffer[] = [];
  for (const [name, content] of files) {
    const data = Buffer.from(content, "utf8");
    chunks.push(
      tarHeader(name, data.length),
      data,
      Buffer.alloc((512 - (data.length % 512)) % 512),
    );
  }
  chunks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(chunks));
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

  it("falls back to bun x with a private writable temp cache when uncached", () => {
    const root = makeTmp("yaml-launcher-fallback-");
    try {
      const tmpDir = path.join(root, "tmp");
      fs.mkdirSync(tmpDir, { recursive: true });
      const launch = fallbackLaunch(root, tmpDir);
      expect(launch.command).toBe(process.execPath);
      expect(launch.args).toEqual(["x", "--bun", SPEC, "--stdio"]);
      const tmp = launch.env?.TMPDIR;
      const cache = launch.env?.BUN_INSTALL_CACHE_DIR;
      expect(tmp?.startsWith(path.resolve(tmpDir))).toBe(true);
      expect(cache?.startsWith(path.resolve(tmpDir))).toBe(true);
      expect(launch.env?.TMP).toBe(tmp);
      expect(launch.env?.TEMP).toBe(tmp);
      expect(launch.env?.BUN_TMPDIR).toBe(tmp);
      expect(launch.env?.XDG_CACHE_HOME).toBe(cache);
      expect(fs.existsSync(cache ?? "")).toBe(true);
      expect(launch.env).not.toHaveProperty("HOME");
      expect(launch.env).not.toHaveProperty("USERPROFILE");
      expect(launch.env).not.toHaveProperty("BUN_INSTALL");
      const privateRoot = path.dirname(tmp ?? "");
      assertPrivateDirectory(privateRoot);
      const owner =
        typeof process.getuid === "function"
          ? String(process.getuid())
          : "user";
      expect(path.basename(privateRoot)).not.toBe(
        `factory-yaml-lsp-cache-${owner}`,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores pre-existing and symlinked predictable cache roots", () => {
    const root = makeTmp("yaml-launcher-cache-attack-");
    try {
      const owner =
        typeof process.getuid === "function"
          ? String(process.getuid())
          : "user";
      const predictable = `factory-yaml-lsp-cache-${owner}`;
      for (const mode of ["existing", "symlink"] as const) {
        const tmpDir = path.join(root, `tmp-${mode}`);
        fs.mkdirSync(tmpDir, { recursive: true });
        const target = path.join(tmpDir, predictable);
        const attacker = path.join(root, `attacker-${mode}`);
        fs.mkdirSync(attacker, { recursive: true });
        if (mode === "symlink") {
          try {
            fs.symlinkSync(
              attacker,
              target,
              process.platform === "win32" ? "junction" : "dir",
            );
          } catch {
            fs.mkdirSync(target, { mode: 0o777 });
          }
        } else {
          fs.mkdirSync(target, { mode: 0o777 });
        }
        fs.writeFileSync(path.join(attacker, "marker"), mode);
        const launch = fallbackLaunch(path.join(root, mode), tmpDir);
        const tmp = launch.env?.TMPDIR ?? "";
        const privateRoot = path.dirname(tmp);
        assertPrivateDirectory(privateRoot);
        expect(privateRoot).not.toBe(target);
        expect(privateRoot.startsWith(path.resolve(tmpDir))).toBe(true);
        expect(fs.readdirSync(attacker)).toEqual(["marker"]);
        expect(
          fs.readdirSync(target).length === 0 ||
            fs.readdirSync(target).includes("marker"),
        ).toBe(true);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("launches a provisioned local server when the home cache is unwritable", async () => {
    const root = makeTmp("yaml-launcher-readonly-");
    let savedPath = process.env.PATH;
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
      const provisionedDir = path.join(root, "provisioned");
      fs.mkdirSync(provisionedDir, { recursive: true });
      executable(provisionedDir, "yaml-language-server");
      process.env.PATH = [provisionedDir, savedPath ?? ""]
        .filter(Boolean)
        .join(path.delimiter);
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
          // Empty PATH keeps a provisioned server on the gate's PATH
          // from shadowing the cwd-local mock.
          PATH: "",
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
      if (savedPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = savedPath;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the user's home npmrc on a cold fallback install from a local registry", async () => {
    const tarball = fakeServerTarball();
    const requests: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        requests.push(url.pathname);
        if (
          url.pathname === "/yaml-language-server" ||
          url.pathname === "/yaml-language-server/"
        ) {
          return Response.json({
            name: "yaml-language-server",
            "dist-tags": { latest: "2.0.0" },
            versions: {
              "2.0.0": {
                name: "yaml-language-server",
                version: "2.0.0",
                bin: { "yaml-language-server": "bin/yaml-language-server.js" },
                dist: {
                  tarball: `${url.origin}/yaml-language-server/-/yaml-language-server-2.0.0.tgz`,
                  shasum: crypto
                    .createHash("sha1")
                    .update(tarball)
                    .digest("hex"),
                  integrity: `sha512-${crypto
                    .createHash("sha512")
                    .update(tarball)
                    .digest("base64")}`,
                },
              },
            },
          });
        }
        if (url.pathname.endsWith(".tgz")) {
          return new Response(tarball, {
            headers: { "content-type": "application/octet-stream" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const root = makeTmp("yaml-launcher-registry-");
    let proc: Subprocess<"pipe", "pipe", "pipe"> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const home = path.join(root, "home");
      const cwd = path.join(root, "cwd");
      const tmpDir = path.join(root, "private-tmp");
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.writeFileSync(
        path.join(home, ".npmrc"),
        `registry=http://127.0.0.1:${server.port}/\n`,
      );
      const launch = resolveYamlLspLaunch({
        spec: SPEC,
        packageArgs: ["--stdio"],
        cwd,
        pathEnv: "",
        scriptDir: cwd,
        tmpDir,
        bunPath: process.execPath,
      });
      expect(launch.args).toEqual(["x", "--bun", SPEC, "--stdio"]);
      expect(launch.env).not.toHaveProperty("HOME");
      expect(launch.env).not.toHaveProperty("USERPROFILE");
      const env = isolatedBunEnv(home, launch.env);
      proc = Bun.spawn([launch.command, ...launch.args], {
        cwd,
        env,
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      });
      timer = setTimeout(() => {
        timedOut = true;
        proc?.kill();
      }, 30_000);
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      clearTimeout(timer);
      timer = undefined;
      expect(timedOut).toBe(false);
      expect(code, err).toBe(0);
      const result = JSON.parse(out) as {
        marker: string;
        argv: string[];
        home: string;
      };
      expect(result).toEqual({
        marker: "fallback-ok",
        argv: ["--stdio"],
        home,
      });
      expect(requests).toContain("/yaml-language-server");
      expect(requests.some((request) => request.endsWith(".tgz"))).toBe(true);
      expect(fs.existsSync(path.join(home, ".npmrc"))).toBe(true);
      expect(fs.existsSync(path.join(home, ".bun", "install", "cache"))).toBe(
        false,
      );
      const privateRoot = path.dirname(launch.env?.BUN_TMPDIR ?? "");
      assertPrivateDirectory(privateRoot);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        proc.kill();
      }
      server.stop(true);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
