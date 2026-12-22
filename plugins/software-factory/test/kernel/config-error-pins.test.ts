import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { readLayer } from "../../src/kernel/config/load.js";
import {
  findLaunchRoot,
  resolveLaunchTarget,
} from "../../src/kernel/config.js";
import { parseManifestXml } from "../../src/kernel/config/manifest-xml.js";
import {
  FrontClassError,
  readFrontClass,
} from "../../src/kernel/flow-context.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";
import {
  runValidate,
  validRunConfig,
  withTmp,
  writeFile,
} from "../helpers/validate.js";

/** A runtime whose goal store resolves `class.yaml` to `file`. */
function classRuntime(file: string): KernelRuntime {
  return { store: { pathOf: () => file } } as unknown as KernelRuntime;
}

/** A temp dir whose `rel` is a directory, so reading it fails with EISDIR. */
function unreadableFile(rel: string): string {
  const root = makeTmp("factory-config-error-");
  const file = path.join(root, rel);
  fs.mkdirSync(file, { recursive: true });
  return file;
}

function withEnvVar(name: string, value: string | undefined, fn: () => void) {
  const prior = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    fn();
  } finally {
    if (prior === undefined) delete process.env[name];
    else process.env[name] = prior;
  }
}

describe("config read-failure routing", () => {
  it("readFrontClass throws FrontClassError on an unreadable class.yaml", () => {
    const file = unreadableFile("class.yaml");
    expect(() => readFrontClass(classRuntime(file))).toThrow(FrontClassError);
    expect(() => readFrontClass(classRuntime(file))).toThrow(
      /class\.yaml is not valid YAML: EISDIR/,
    );
  });

  it("readLayer returns a (yaml) finding on an unreadable layer", () => {
    const file = unreadableFile("process.yaml");
    const layer = readLayer(file);
    expect(layer.data).toBeUndefined();
    expect(layer.findings).toHaveLength(1);
    expect(layer.findings[0]).toMatchObject({ file, key: "(yaml)" });
    expect(layer.findings[0]?.message).toContain("EISDIR");
  });

  it("an unreadable repo.yaml leaves resolveLaunchTarget with no back end", () => {
    const root = makeTmp("factory-config-error-");
    fs.mkdirSync(path.join(root, ".git"));
    fs.mkdirSync(path.join(root, ".factory", "repo.yaml"), {
      recursive: true,
    });
    expect(resolveLaunchTarget(root)).toMatchObject({
      kind: "repo",
      root: path.resolve(root),
    });
  });
});

describe("findLaunchRoot GIT_CEILING_DIRECTORIES", () => {
  it("stops .git discovery at ceiling directories while still checking start and nested repos", () => {
    const ancestor = makeTmp("factory-ceiling-");
    fs.mkdirSync(path.join(ancestor, ".git"));
    const nestedTmp = path.join(ancestor, "tmp");
    const fixture = path.join(nestedTmp, "fixture");
    const nestedRepo = path.join(nestedTmp, "repo");
    const nestedRepoSub = path.join(nestedRepo, "sub");
    const blockerFile = path.join(ancestor, "not-a-dir");
    const unresolvable = path.join(blockerFile, "child");
    fs.mkdirSync(fixture, { recursive: true });
    fs.mkdirSync(path.join(nestedRepo, ".git"), { recursive: true });
    fs.mkdirSync(nestedRepoSub, { recursive: true });
    fs.writeFileSync(blockerFile, "");

    withEnvVar("GIT_CEILING_DIRECTORIES", undefined, () => {
      expect(findLaunchRoot(fixture)).toBe(ancestor);
    });
    withEnvVar("GIT_CEILING_DIRECTORIES", nestedTmp, () => {
      expect(findLaunchRoot(fixture)).toBeNull();
      expect(findLaunchRoot(nestedRepoSub)).toBe(nestedRepo);
    });
    withEnvVar("GIT_CEILING_DIRECTORIES", ancestor, () => {
      expect(findLaunchRoot(fixture)).toBeNull();
      // Matches Git: a ceiling stops ascension into it, not checking start itself.
      expect(findLaunchRoot(ancestor)).toBe(ancestor);
    });
    withEnvVar("GIT_CEILING_DIRECTORIES", "relative/ceiling", () => {
      expect(findLaunchRoot(fixture)).toBe(ancestor);
    });
    withEnvVar("GIT_CEILING_DIRECTORIES", unresolvable, () => {
      expect(findLaunchRoot(fixture)).toBe(ancestor);
    });
    withEnvVar(
      "GIT_CEILING_DIRECTORIES",
      [unresolvable, nestedTmp].join(path.delimiter),
      () => {
        expect(findLaunchRoot(fixture)).toBeNull();
      },
    );
  });

  it("withTmp isolates validate from a stray .git above TMPDIR and restores the ceiling", async () => {
    const ancestor = makeTmp("factory-validate-ceiling-");
    fs.mkdirSync(path.join(ancestor, ".git"));
    const nestedTmp = path.join(ancestor, "tmp");
    fs.mkdirSync(nestedTmp);
    const leakedWorktrees = path.join(
      path.dirname(ancestor),
      ".factory-worktrees",
      path.basename(ancestor),
    );
    const tmpKeys = ["TMPDIR", "TMP", "TEMP"] as const;
    const priorTmp = {
      TMPDIR: process.env.TMPDIR,
      TMP: process.env.TMP,
      TEMP: process.env.TEMP,
    };
    const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
    const nativeTemp = spyOn(hostOs(), "nativeTempRoot").mockReturnValue(
      nestedTmp,
    );
    for (const key of tmpKeys) process.env[key] = nestedTmp;
    delete process.env.GIT_CEILING_DIRECTORIES;
    try {
      await withTmp(async (root) => {
        expect(path.dirname(root)).toBe(nestedTmp);
        expect(findLaunchRoot(root)).toBeNull();
        const file = writeFile(root, "run.yaml", validRunConfig());
        // Pin --repo so the fixture does not load the checkout's process.yaml.
        const result = await runValidate(file, ["--repo", root]);
        expect(result.code).toBe(0);
        expect(result.err).toBe("");
        expect(result.out).toContain(": valid");
      })();
      expect(process.env.GIT_CEILING_DIRECTORIES).toBeUndefined();
      expect(fs.existsSync(leakedWorktrees)).toBe(false);
    } finally {
      nativeTemp.mockRestore();
      for (const key of tmpKeys) {
        if (priorTmp[key] === undefined) delete process.env[key];
        else process.env[key] = priorTmp[key];
      }
      if (priorCeiling === undefined) {
        delete process.env.GIT_CEILING_DIRECTORIES;
      } else {
        process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
      }
      removeTree(leakedWorktrees);
    }
  }, 60_000);
});

describe("manifest XML rejections", () => {
  it("rejects a second root element", () => {
    expect(() => parseManifestXml("<manifest/><manifest/>")).toThrow(
      SyntaxError,
    );
    expect(() => parseManifestXml("<manifest/><manifest/>")).toThrow(
      /Only one root element is allowed/,
    );
  });

  it("rejects a duplicate attribute", () => {
    expect(() =>
      parseManifestXml('<manifest><project name="app" name="lib"/></manifest>'),
    ).toThrow(SyntaxError);
    expect(() =>
      parseManifestXml('<manifest><project name="app" name="lib"/></manifest>'),
    ).toThrow(/Duplicate attribute 'name'/);
  });

  it("rejects an empty document", () => {
    expect(() => parseManifestXml("")).toThrow(SyntaxError);
    expect(() => parseManifestXml("")).toThrow(/must have a root element/);
  });
});
