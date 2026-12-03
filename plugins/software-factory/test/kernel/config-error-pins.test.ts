import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { readLayer } from "../../src/kernel/config/load.js";
import { resolveLaunchTarget } from "../../src/kernel/config.js";
import { parseManifestXml } from "../../src/kernel/config/manifest-xml.js";
import {
  FrontClassError,
  readFrontClass,
} from "../../src/kernel/flow-context.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { removeAtFileEnd } from "../setup/tmp-cleanup.js";

/** A runtime whose goal store resolves `class.yaml` to `file`. */
function classRuntime(file: string): KernelRuntime {
  return { store: { pathOf: () => file } } as unknown as KernelRuntime;
}

/** A temp dir whose `rel` is a directory, so reading it fails with EISDIR. */
function unreadableFile(rel: string): string {
  const root = makeTmp("factory-config-error-");
  removeAtFileEnd(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, rel);
  fs.mkdirSync(file, { recursive: true });
  return file;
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
    removeAtFileEnd(() => fs.rmSync(root, { recursive: true, force: true }));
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
