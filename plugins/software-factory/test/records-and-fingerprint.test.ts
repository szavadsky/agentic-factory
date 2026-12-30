import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { writeTextAtomic } from "../src/core/atomic-write.js";
import { type ConcernInput, concernFingerprint } from "../src/core/concerns.js";
import { fingerprintText } from "../src/core/fingerprint.js";
import { removeTreeSync } from "../src/core/fs-retry.js";
import { readText, readYaml, writeYamlAtomic } from "../src/core/records/io.js";
import { forceHostPlatform } from "./helpers/platform.js";
import { makeTmp } from "./helpers/tmp.js";

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated rename failure`), {
    code,
  });
}

describe("fingerprint", () => {
  it("normalizes text and fingerprints it consistently", () => {
    const textA = "  Hello   World \r\n Line 2  ";
    const textB = "hello world\nline 2";
    expect(fingerprintText(textA)).toBe(fingerprintText(textB));
    expect(fingerprintText("a")).not.toBe(fingerprintText("b"));
  });

  it("fingerprints concerns stably across whitespace and severity", () => {
    const a: ConcernInput = {
      kind: "risk",
      summary: "  Race   in lock ",
      location: { file: "a.ts" },
      severity: "high",
    };
    const b: ConcernInput = {
      kind: "risk",
      summary: "race in lock",
      location: { file: "a.ts" },
      severity: "low",
    };
    expect(concernFingerprint(a)).toBe(concernFingerprint(b));
    expect(concernFingerprint(a)).not.toBe(
      concernFingerprint({ kind: "risk", summary: "race in lock" }),
    );
  });
});

describe("record IO", () => {
  let dir: string;

  beforeAll(() => {
    dir = makeTmp("factory-records-test-");
  });

  afterAll(() => {
    removeTreeSync(dir);
  });

  it("writes text atomically and reads it back", async () => {
    const file = path.join(dir, "nested", "file.txt");
    await writeTextAtomic(file, "hello");
    expect(await readText(file)).toBe("hello");
    expect(fs.readFileSync(file, "utf8")).toBe("hello");
  });

  it("round-trips YAML", async () => {
    const file = path.join(dir, "data.yaml");
    const data = { status: "open", nested: { items: [1, 2] } };
    await writeYamlAtomic(file, data);
    expect(await readYaml(file)).toEqual(data);
    expect(yaml.parse(fs.readFileSync(file, "utf8"))).toEqual(data);
  });

  it("surfaces ENOENT for missing files", async () => {
    await expect(readText(path.join(dir, "missing.txt"))).rejects.toMatchObject(
      {
        code: "ENOENT",
      },
    );
    await expect(
      readYaml(path.join(dir, "missing.yaml")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("retries transient Windows rename errors and cleans up temp files", async () => {
    const restorePlatform = forceHostPlatform("windows");
    const origRename = fs.promises.rename.bind(fs.promises);
    try {
      for (const code of ["EPERM", "EBUSY", "EACCES"]) {
        const file = path.join(dir, `retry-${code}.txt`);
        let failures = 2;
        let calls = 0;
        const spy = spyOn(fs.promises, "rename").mockImplementation(((
          from: Parameters<typeof fs.promises.rename>[0],
          to: Parameters<typeof fs.promises.rename>[1],
        ) => {
          calls += 1;
          if (failures > 0) {
            failures -= 1;
            return Promise.reject(errnoError(code));
          }
          return origRename(from, to);
        }) as typeof fs.promises.rename);
        try {
          await writeTextAtomic(file, `value-${code}`);
        } finally {
          spy.mockRestore();
        }
        expect(calls).toBe(3);
        expect(await readText(file)).toBe(`value-${code}`);
        expect(
          fs
            .readdirSync(dir)
            .filter((name) => name.startsWith(`.retry-${code}.txt.tmp.`)),
        ).toEqual([]);
      }
    } finally {
      restorePlatform();
    }
  });

  it("fails immediately on a non-retryable rename error on Windows", async () => {
    const restorePlatform = forceHostPlatform("windows");
    const file = path.join(dir, "enoent.txt");
    let calls = 0;
    const spy = spyOn(fs.promises, "rename").mockImplementation(((
      _from: Parameters<typeof fs.promises.rename>[0],
      _to: Parameters<typeof fs.promises.rename>[1],
    ) => {
      calls += 1;
      return Promise.reject(errnoError("ENOENT"));
    }) as typeof fs.promises.rename);
    try {
      await expect(writeTextAtomic(file, "value")).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      spy.mockRestore();
      restorePlatform();
    }
    expect(calls).toBe(1);
    expect(
      fs.readdirSync(dir).filter((name) => name.startsWith(".enoent.txt.tmp.")),
    ).toEqual([]);
  });

  it("does not retry a transient rename error outside Windows", async () => {
    const restorePlatform = forceHostPlatform("linux");
    const file = path.join(dir, "linux-transient.txt");
    fs.writeFileSync(file, "prior");
    let calls = 0;
    const spy = spyOn(fs.promises, "rename").mockImplementation(((
      _from: Parameters<typeof fs.promises.rename>[0],
      _to: Parameters<typeof fs.promises.rename>[1],
    ) => {
      calls += 1;
      return Promise.reject(errnoError("EPERM"));
    }) as typeof fs.promises.rename);
    try {
      await expect(writeTextAtomic(file, "value")).rejects.toMatchObject({
        code: "EPERM",
      });
    } finally {
      spy.mockRestore();
      restorePlatform();
    }
    expect(calls).toBe(1);
    expect(await readText(file)).toBe("prior");
    expect(
      fs
        .readdirSync(dir)
        .filter((name) => name.startsWith(".linux-transient.txt.tmp.")),
    ).toEqual([]);
  });

  it("gives up after the bounded Windows retry attempts", async () => {
    const restorePlatform = forceHostPlatform("windows");
    const file = path.join(dir, "persistent.txt");
    fs.writeFileSync(file, "prior");
    let calls = 0;
    const spy = spyOn(fs.promises, "rename").mockImplementation(((
      _from: Parameters<typeof fs.promises.rename>[0],
      _to: Parameters<typeof fs.promises.rename>[1],
    ) => {
      calls += 1;
      return Promise.reject(errnoError("EPERM"));
    }) as typeof fs.promises.rename);
    try {
      await expect(writeTextAtomic(file, "value")).rejects.toMatchObject({
        code: "EPERM",
      });
    } finally {
      spy.mockRestore();
      restorePlatform();
    }
    expect(calls).toBe(8);
    expect(await readText(file)).toBe("prior");
    expect(
      fs
        .readdirSync(dir)
        .filter((name) => name.startsWith(".persistent.txt.tmp.")),
    ).toEqual([]);
  });

  it("serializes concurrent writers to the same path", async () => {
    const file = path.join(dir, "concurrent.txt");
    const origRename = fs.promises.rename.bind(fs.promises);
    let active = 0;
    let maxActive = 0;
    const spy = spyOn(fs.promises, "rename").mockImplementation(((
      from: Parameters<typeof fs.promises.rename>[0],
      to: Parameters<typeof fs.promises.rename>[1],
    ) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise<void>((resolve) => setTimeout(resolve, 20))
        .then(() => origRename(from, to))
        .finally(() => {
          active -= 1;
        });
    }) as typeof fs.promises.rename);
    try {
      await Promise.all([
        writeTextAtomic(file, "first"),
        writeTextAtomic(file, "second"),
      ]);
    } finally {
      spy.mockRestore();
    }
    expect(maxActive).toBe(1);
    expect(await readText(file)).toBe("second");
  });

  it("sweeps temp siblings of dead writers and keeps live or unprovable ones", async () => {
    const file = path.join(dir, "swept.txt");
    const exited = spawn(process.execPath, ["-e", "process.exit(0)"]);
    const deadPid = exited.pid;
    await new Promise<void>((resolve, reject) => {
      exited.once("error", reject);
      exited.once("exit", () => resolve());
    });
    expect(deadPid).toBeDefined();
    const stamp = "1700000000000.abcdef012345";
    const deadSibling = path.join(dir, `.swept.txt.tmp.${deadPid}.${stamp}`);
    const ownSibling = path.join(dir, `.swept.txt.tmp.${process.pid}.${stamp}`);
    const legacySibling = path.join(dir, `swept.txt.tmp.${stamp}`);
    const otherSibling = path.join(dir, `.other.txt.tmp.${deadPid}.${stamp}`);
    const sleeper = spawn(process.execPath, [
      "-e",
      "setTimeout(() => {}, 10000)",
    ]);
    try {
      const livePid = sleeper.pid;
      expect(livePid).toBeDefined();
      const liveSibling = path.join(dir, `.swept.txt.tmp.${livePid}.${stamp}`);
      for (const sibling of [
        deadSibling,
        ownSibling,
        liveSibling,
        legacySibling,
        otherSibling,
      ]) {
        fs.writeFileSync(sibling, "stale");
      }
      await writeTextAtomic(file, "value");
      expect(fs.existsSync(deadSibling)).toBe(false);
      expect(fs.existsSync(ownSibling)).toBe(false);
      expect(fs.existsSync(liveSibling)).toBe(true);
      expect(fs.existsSync(legacySibling)).toBe(true);
      expect(fs.existsSync(otherSibling)).toBe(true);
      expect(await readText(file)).toBe("value");
    } finally {
      sleeper.kill();
    }
  });
});
