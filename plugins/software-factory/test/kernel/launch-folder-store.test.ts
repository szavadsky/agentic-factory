import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { writeTextSync } from "../../src/core/atomic-write.js";
import { prepareFolderSync } from "../../src/kernel/agent/launch-folder-store.js";
import { forceHostPlatform } from "../helpers/platform.js";
import { makeTmp } from "../helpers/tmp.js";

function renameLock(code: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: simulated rename lock`);
  (error as NodeJS.ErrnoException).code = code;
  return error as NodeJS.ErrnoException;
}

describe("sync atomic write", () => {
  it("retries a Windows lock that clears and replaces the file whole", () => {
    const dir = makeTmp("factory-atomic-sync-retry-");
    const file = path.join(dir, "manifest.yaml");
    fs.writeFileSync(file, "previous\n");
    const restore = forceHostPlatform("windows");
    const original = fs.renameSync.bind(fs);
    let failures = 2;
    let calls = 0;
    const spy = spyOn(fs, "renameSync").mockImplementation(((
      from: Parameters<typeof fs.renameSync>[0],
      to: Parameters<typeof fs.renameSync>[1],
    ) => {
      calls += 1;
      if (failures > 0) {
        failures -= 1;
        throw renameLock("EPERM");
      }
      return original(from, to);
    }) as typeof fs.renameSync);
    try {
      writeTextSync(file, "next\n");
    } finally {
      spy.mockRestore();
      restore();
    }
    expect(calls).toBe(3);
    expect(fs.readFileSync(file, "utf8")).toBe("next\n");
    expect(
      fs.readdirSync(dir).filter((name) => name.includes(".tmp.")),
    ).toEqual([]);
  });

  it("fails loudly on a persistent Windows lock and leaves the previous file whole", () => {
    const dir = makeTmp("factory-atomic-sync-fail-");
    const file = path.join(dir, "manifest.yaml");
    fs.writeFileSync(file, "previous\n");
    const restore = forceHostPlatform("windows");
    let calls = 0;
    const spy = spyOn(fs, "renameSync").mockImplementation(((
      _from: Parameters<typeof fs.renameSync>[0],
      _to: Parameters<typeof fs.renameSync>[1],
    ) => {
      calls += 1;
      throw renameLock("EBUSY");
    }) as typeof fs.renameSync);
    try {
      expect(() => writeTextSync(file, "next\n")).toThrow(/EBUSY/);
    } finally {
      spy.mockRestore();
      restore();
    }
    expect(calls).toBe(8);
    expect(fs.readFileSync(file, "utf8")).toBe("previous\n");
    expect(
      fs.readdirSync(dir).filter((name) => name.includes(".tmp.")),
    ).toEqual([]);
  });

  it("does not retry rename errors on other systems", () => {
    const dir = makeTmp("factory-atomic-sync-posix-");
    const file = path.join(dir, "manifest.yaml");
    fs.writeFileSync(file, "previous\n");
    const restore = forceHostPlatform("linux");
    let calls = 0;
    const spy = spyOn(fs, "renameSync").mockImplementation(((
      _from: Parameters<typeof fs.renameSync>[0],
      _to: Parameters<typeof fs.renameSync>[1],
    ) => {
      calls += 1;
      throw renameLock("EPERM");
    }) as typeof fs.renameSync);
    try {
      expect(() => writeTextSync(file, "next\n")).toThrow(/EPERM/);
    } finally {
      spy.mockRestore();
      restore();
    }
    expect(calls).toBe(1);
    expect(fs.readFileSync(file, "utf8")).toBe("previous\n");
    expect(
      fs.readdirSync(dir).filter((name) => name.includes(".tmp.")),
    ).toEqual([]);
  });
});

describe("launch folder prepare writes", () => {
  it("retries a Windows lock during the step swap and installs the new step", () => {
    const root = makeTmp("factory-prepare-retry-");
    const folder = path.join(root, "folder");
    prepareFolderSync(
      folder,
      "implement",
      { "task.md": "previous\n" },
      "version: 1\n",
    );
    const restore = forceHostPlatform("windows");
    const original = fs.renameSync.bind(fs);
    let failures = 2;
    let swapCalls = 0;
    const spy = spyOn(fs, "renameSync").mockImplementation(((
      from: Parameters<typeof fs.renameSync>[0],
      to: Parameters<typeof fs.renameSync>[1],
    ) => {
      const source = path.basename(String(from));
      const target = path.basename(String(to));
      if (target === "implement" && source.startsWith(".tmp-implement~")) {
        swapCalls += 1;
        if (failures > 0) {
          failures -= 1;
          throw renameLock("EBUSY");
        }
      }
      return original(from, to);
    }) as typeof fs.renameSync);
    try {
      prepareFolderSync(
        folder,
        "implement",
        { "task.md": "next\n" },
        "version: 2\n",
      );
    } finally {
      spy.mockRestore();
      restore();
    }
    expect(swapCalls).toBe(3);
    expect(
      fs.readFileSync(
        path.join(folder, "steps", "implement", "task.md"),
        "utf8",
      ),
    ).toBe("next\n");
    expect(fs.readFileSync(path.join(folder, "manifest.yaml"), "utf8")).toBe(
      "version: 2\n",
    );
    expect(fs.readdirSync(path.join(folder, "steps"))).toEqual(["implement"]);
  });

  it("leaves the previous step folder when a prepare fails at the manifest", () => {
    const root = makeTmp("factory-prepare-rollback-");
    const folder = path.join(root, "folder");
    const stepDir = path.join(folder, "steps", "implement");
    prepareFolderSync(
      folder,
      "implement",
      { "task.md": "previous\n" },
      "version: 1\n",
    );
    fs.writeFileSync(path.join(stepDir, "part-of-step.md"), "stays\n");
    const manifestPath = path.join(folder, "manifest.yaml");
    const restore = forceHostPlatform("windows");
    const original = fs.renameSync.bind(fs);
    const spy = spyOn(fs, "renameSync").mockImplementation(((
      from: Parameters<typeof fs.renameSync>[0],
      to: Parameters<typeof fs.renameSync>[1],
    ) => {
      if (String(to) === manifestPath) throw renameLock("EPERM");
      return original(from, to);
    }) as typeof fs.renameSync);
    try {
      expect(() =>
        prepareFolderSync(
          folder,
          "implement",
          { "task.md": "next\n", "only-new.md": "new\n" },
          "version: 2\n",
        ),
      ).toThrow(/EPERM/);
    } finally {
      spy.mockRestore();
      restore();
    }
    expect(fs.readFileSync(path.join(stepDir, "task.md"), "utf8")).toBe(
      "previous\n",
    );
    expect(fs.readFileSync(path.join(stepDir, "part-of-step.md"), "utf8")).toBe(
      "stays\n",
    );
    expect(fs.existsSync(path.join(stepDir, "only-new.md"))).toBe(false);
    expect(fs.readFileSync(manifestPath, "utf8")).toBe("version: 1\n");
    expect(fs.readdirSync(path.join(folder, "steps"))).toEqual(["implement"]);
    expect(fs.existsSync(path.join(folder, ".prepare.lock"))).toBe(false);
  });
});
