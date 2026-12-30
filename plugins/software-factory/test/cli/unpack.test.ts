import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { shippedEntries } from "../../src/cli/commands/unpack.js";
import { validateFile } from "../../src/cli/commands.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { loadConfigs, resolveLaunchTarget } from "../../src/kernel/config.js";
import { dryRunPrompts } from "../../src/kernel/prompt-dry-run.js";
import { makeTmp } from "../helpers/tmp.js";
import { validRunConfig } from "../helpers/validate.js";
import { runDispatch } from "./capture-helpers.js";

let roots: string[];
let base: string;

beforeEach(() => {
  base = makeTmp("factory-unpack-test-");
  roots = [base];
});

afterEach(() => {
  for (const root of roots) removeTreeSync(root);
});

function at(root: string, relative: string): string {
  return path.join(root, relative);
}

function unpack(root: string, extra: string[] = []) {
  return runDispatch(["unpack", "--repo", root, ...extra]);
}

function shippedSource(root: string, destination: string): string {
  const entry = shippedEntries(root, true, true).find(
    (candidate) => candidate.destination === at(root, destination),
  );
  if (!entry) throw new Error(`no shipped entry for ${destination}`);
  return entry.source;
}

describe("factory unpack", () => {
  it("copies the shipped process config and prompt tree byte-for-byte", async () => {
    const root = base;
    const result = await unpack(root);

    expect(result.code, result.err).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toContain(".factory/process.yaml");
    expect(result.out).toContain(".factory/prompts/top/initial/implementer.md");
    const configSource = shippedSource(root, ".factory/process.yaml");
    const promptSource = shippedSource(
      root,
      ".factory/prompts/top/initial/implementer.md",
    );
    expect(
      configSource.replaceAll("\\", "/").endsWith("config/process.yaml"),
    ).toBe(true);
    expect(
      promptSource
        .replaceAll("\\", "/")
        .endsWith("prompts/top/initial/implementer.md"),
    ).toBe(true);
    expect(
      fs
        .readFileSync(at(root, ".factory/process.yaml"))
        .equals(fs.readFileSync(configSource)),
    ).toBe(true);
    expect(
      fs
        .readFileSync(at(root, ".factory/prompts/top/initial/implementer.md"))
        .equals(fs.readFileSync(promptSource)),
    ).toBe(true);
    expect(
      fs.existsSync(
        at(root, ".factory/prompts/top/messages/architect-repair.md"),
      ),
    ).toBe(true);
    expect(fs.existsSync(at(root, ".factory/prompts/include/turn/qa.md"))).toBe(
      true,
    );
  });

  it("lists skipped files and leaves existing files untouched without --force", async () => {
    const root = base;
    expect((await unpack(root)).code).toBe(0);
    fs.writeFileSync(at(root, ".factory/process.yaml"), "reminders: 2\n");
    fs.writeFileSync(
      at(root, ".factory/prompts/top/initial/implementer.md"),
      "edited\n",
    );

    const result = await unpack(root);

    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain("skipped .factory/process.yaml");
    expect(result.out).toContain(
      "skipped .factory/prompts/top/initial/implementer.md",
    );
    expect(result.out).toContain("0 written");
    expect(fs.readFileSync(at(root, ".factory/process.yaml"), "utf8")).toBe(
      "reminders: 2\n",
    );
    expect(
      fs.readFileSync(
        at(root, ".factory/prompts/top/initial/implementer.md"),
        "utf8",
      ),
    ).toBe("edited\n");
  });

  it("restores existing files with --force", async () => {
    const root = base;
    expect((await unpack(root)).code).toBe(0);
    fs.writeFileSync(at(root, ".factory/process.yaml"), "reminders: 2\n");
    fs.writeFileSync(
      at(root, ".factory/prompts/top/initial/implementer.md"),
      "edited\n",
    );

    const result = await unpack(root, ["--force"]);

    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain("0 skipped");
    const configSource = shippedSource(root, ".factory/process.yaml");
    const promptSource = shippedSource(
      root,
      ".factory/prompts/top/initial/implementer.md",
    );
    expect(
      fs
        .readFileSync(at(root, ".factory/process.yaml"))
        .equals(fs.readFileSync(configSource)),
    ).toBe(true);
    expect(
      fs
        .readFileSync(at(root, ".factory/prompts/top/initial/implementer.md"))
        .equals(fs.readFileSync(promptSource)),
    ).toBe(true);
  });

  it("limits the copy with --prompts-only and --config-only", async () => {
    const promptsRoot = base;
    const promptsOnly = await unpack(promptsRoot, ["--prompts-only"]);
    expect(promptsOnly.code, promptsOnly.err).toBe(0);
    expect(fs.existsSync(at(promptsRoot, ".factory/process.yaml"))).toBe(false);
    expect(
      fs.existsSync(
        at(promptsRoot, ".factory/prompts/top/initial/implementer.md"),
      ),
    ).toBe(true);

    const configRoot = makeTmp("factory-unpack-test-");
    roots.push(configRoot);
    const configOnly = await unpack(configRoot, ["--config-only"]);
    expect(configOnly.code, configOnly.err).toBe(0);
    expect(fs.existsSync(at(configRoot, ".factory/process.yaml"))).toBe(true);
    expect(fs.existsSync(at(configRoot, ".factory/prompts"))).toBe(false);
  });

  it("rejects --prompts-only together with --config-only", async () => {
    const root = base;
    const result = await unpack(root, ["--prompts-only", "--config-only"]);

    expect(result.code).toBe(1);
    expect(result.err).toContain("--prompts-only");
    expect(result.err).toContain("--config-only");
    expect(fs.existsSync(at(root, ".factory"))).toBe(false);
  });

  it("unpacks a valid process config and prompts that dry-run renders", async () => {
    const root = base;
    expect((await unpack(root)).code).toBe(0);
    fs.writeFileSync(at(root, ".factory/run.yaml"), validRunConfig());

    const validation = await validateFile(at(root, ".factory/process.yaml"), {
      repo: root,
      offline: true,
    });
    expect(validation.findings).toEqual([]);

    const target = resolveLaunchTarget(root);
    const configs = loadConfigs(target);
    const renders = dryRunPrompts(configs, target);
    expect(renders.map((render) => render.name)).toContain("implementer");
  });

  it("documents the command and its flags in --help", async () => {
    const result = await runDispatch(["unpack", "--help"]);

    expect(result.code).toBe(0);
    expect(result.out).toContain(
      "factory unpack [--repo <path>] [--force] [--prompts-only] [--config-only]",
    );
  });
});
