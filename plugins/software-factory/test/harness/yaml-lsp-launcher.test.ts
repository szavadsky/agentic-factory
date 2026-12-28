import { describe, expect, it } from "bun:test";
import type { Subprocess } from "bun";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { resolveYamlLspLaunch } from "../../src/harness/lsp/yaml-server.js";
import { makeTmp } from "../helpers/tmp.js";

const SPEC = "yaml-language-server@2.0.0";
const FALLBACK_SPEC = "yaml-language-server@0.0.0-fallback-probe";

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

function isolatedBunEnv(home: string): Record<string, string> {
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
  return env;
}

/** The inherited PATH without any directory carrying a provisioned YAML server. */
function pathWithoutYamlServer(): string {
  const names =
    process.platform === "win32"
      ? [
          "yaml-language-server.exe",
          "yaml-language-server.cmd",
          "yaml-language-server.bat",
          "yaml-language-server",
        ]
      : ["yaml-language-server"];
  return (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(
      (dir) =>
        dir !== "" &&
        !names.some((name) => fs.existsSync(path.join(dir, name))),
    )
    .join(path.delimiter);
}

function fallbackLaunch(root: string): ReturnType<typeof resolveYamlLspLaunch> {
  const cwd = path.join(root, "worktree");
  fs.mkdirSync(cwd, { recursive: true });
  localPackage(cwd, "1.0.0");
  return resolveYamlLspLaunch({
    spec: SPEC,
    packageArgs: ["--stdio"],
    cwd,
    pathEnv: "",
    scriptDir: cwd,
  });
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

function fakeServerTarball(version: string): Buffer {
  const packageJson = JSON.stringify({
    name: "yaml-language-server",
    version,
    bin: { "yaml-language-server": "bin/yaml-language-server.js" },
  });
  const script = `#!/usr/bin/env node\nconsole.log(JSON.stringify({
  marker: "fallback-ok",
  argv: process.argv.slice(2),
  env: {
    HOME: process.env.HOME ?? null,
    USERPROFILE: process.env.USERPROFILE ?? null,
    TMPDIR: process.env.TMPDIR ?? null,
    TMP: process.env.TMP ?? null,
    TEMP: process.env.TEMP ?? null,
    BUN_TMPDIR: process.env.BUN_TMPDIR ?? null,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? null,
    BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR ?? null,
    FACTORY_YAML_ENV_PROBE: process.env.FACTORY_YAML_ENV_PROBE ?? null,
  },
}));\n`;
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

function launcherScript(): string {
  return path.join(
    import.meta.dir,
    "..",
    "..",
    "src",
    "harness",
    "lsp",
    "yaml-server.ts",
  );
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
      });
      expect(launch).toEqual({
        command: provisioned,
        args: ["--stdio"],
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls back to bun x in the inherited environment when uncached", () => {
    const root = makeTmp("yaml-launcher-fallback-");
    try {
      const launch = fallbackLaunch(root);
      expect(launch).toEqual({
        command: process.execPath,
        args: ["x", "--bun", SPEC, "--stdio"],
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("launches a local server through the launcher script", async () => {
    const root = makeTmp("yaml-launcher-local-script-");
    try {
      const cwd = path.join(root, "worktree");
      fs.mkdirSync(cwd, { recursive: true });
      localPackage(cwd, "2.0.0");
      const proc = Bun.spawn(
        [process.execPath, launcherScript(), SPEC, "--stdio"],
        {
          cwd,
          env: { ...process.env, PATH: "" },
          stdout: "pipe",
          stderr: "pipe",
          windowsHide: true,
        },
      );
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

  it("falls back through the launcher with the whole inherited environment and the user's npmrc", async () => {
    const tarball = fakeServerTarball("0.0.0-fallback-probe");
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
            "dist-tags": { latest: "0.0.0-fallback-probe" },
            versions: {
              "0.0.0-fallback-probe": {
                name: "yaml-language-server",
                version: "0.0.0-fallback-probe",
                bin: { "yaml-language-server": "bin/yaml-language-server.js" },
                dist: {
                  tarball: `${url.origin}/yaml-language-server/-/yaml-language-server-0.0.0-fallback-probe.tgz`,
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
      const inheritedTmp = path.join(root, "inherited-tmp");
      const inheritedTemp = path.join(root, "inherited-temp");
      const inheritedBunTmp = path.join(root, "inherited-bun-tmp");
      const inheritedXdgCache = path.join(root, "inherited-xdg-cache");
      const inheritedBunCache = path.join(root, "inherited-bun-cache");
      for (const dir of [
        home,
        cwd,
        inheritedTmp,
        inheritedTemp,
        inheritedBunTmp,
        inheritedXdgCache,
        inheritedBunCache,
      ]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(
        path.join(home, ".npmrc"),
        `registry=http://127.0.0.1:${server.port}/\n`,
      );
      const env: Record<string, string> = {
        ...isolatedBunEnv(home),
        PATH: pathWithoutYamlServer(),
        TMPDIR: inheritedTmp,
        TMP: inheritedTmp,
        TEMP: inheritedTemp,
        BUN_TMPDIR: inheritedBunTmp,
        XDG_CACHE_HOME: inheritedXdgCache,
        BUN_INSTALL_CACHE_DIR: inheritedBunCache,
        FACTORY_YAML_ENV_PROBE: "inherited",
      };
      proc = Bun.spawn(
        [process.execPath, launcherScript(), FALLBACK_SPEC, "--stdio"],
        {
          cwd,
          env,
          stdout: "pipe",
          stderr: "pipe",
          windowsHide: true,
        },
      );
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
      expect(JSON.parse(out)).toEqual({
        marker: "fallback-ok",
        argv: ["--stdio"],
        env: {
          HOME: home,
          USERPROFILE: home,
          TMPDIR: inheritedTmp,
          TMP: inheritedTmp,
          TEMP: inheritedTemp,
          BUN_TMPDIR: inheritedBunTmp,
          XDG_CACHE_HOME: inheritedXdgCache,
          BUN_INSTALL_CACHE_DIR: inheritedBunCache,
          FACTORY_YAML_ENV_PROBE: "inherited",
        },
      });
      expect(requests).toContain("/yaml-language-server");
      expect(requests.some((request) => request.endsWith(".tgz"))).toBe(true);
      expect(fs.existsSync(path.join(home, ".npmrc"))).toBe(true);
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
