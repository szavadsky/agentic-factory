import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runPrompts } from "../helpers/prompts-cli.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";

let root: string;

function section(out: string, marker: string): string {
  const start = out.indexOf(marker);
  if (start === -1) throw new Error(`missing marker: ${marker}`);
  const bodyStart = out.indexOf("\n", start + marker.length);
  const next = out.indexOf("\n===== ", bodyStart);
  return out.slice(bodyStart + 1, next === -1 ? out.length : next);
}

function defs(...lines: string[]): string {
  return [
    "{%- comment -%}definitions{%- endcomment -%}",
    "- `TASKFILE` = `{{ task_path }}`",
    ...lines,
    "{%- comment -%}enddefinitions{%- endcomment -%}",
    "",
  ].join("\n");
}

beforeEach(() => {
  root = makeTmp("prompt-contract-dry-run-");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("factory prompts --dry-run contract report", () => {
  it("renders every variant and message with caller values, top inventories and include graphs", async () => {
    writeTmpFile(
      root,
      ".factory/prompts/top/initial/alpha.md",
      `Do TASKFILE in W.\n{% include 'rules/shared' %}\n${defs("- `X` = `one`", "- `EXTRA` = `none`")}`,
    );
    writeTmpFile(
      root,
      ".factory/prompts/top/resumed/alpha.md",
      `Resume TASKFILE.\n${defs()}`,
    );
    writeTmpFile(
      root,
      ".factory/prompts/top/resumed-denovo/alpha.md",
      `Start fresh with TASKFILE.\n${defs()}`,
    );
    writeTmpFile(
      root,
      ".factory/prompts/top/initial/beta.md",
      `Do TASKFILE only.\n{% include 'rules/shared' %}\n${defs()}`,
    );
    writeTmpFile(
      root,
      ".factory/prompts/top/messages/cause.md",
      `Cause note for TASKFILE.\n${defs()}`,
    );
    writeTmpFile(
      root,
      ".factory/prompts/include/rules/shared.md",
      "{% if defined(X) %}X={{ X }}{% endif %}\n",
    );
    const valuesFile = path.join(root, "values.yaml");
    fs.writeFileSync(valuesFile, "task_path: /from/caller/task.md\n", "utf8");

    const result = await runPrompts([
      "--dry-run",
      "--repo",
      root,
      "--values",
      valuesFile,
    ]);

    expect(result.code, result.err).toBe(0);
    expect(result.err).toBe("");
    for (const marker of [
      "===== alpha =====",
      "===== beta =====",
      "===== top/resumed/alpha =====",
      "===== top/resumed-denovo/alpha =====",
      "===== cause =====",
    ]) {
      expect(result.out).toContain(marker);
    }
    expect(section(result.out, "===== alpha =====")).toContain(
      "/from/caller/task.md",
    );
    expect(section(result.out, "===== beta =====")).toContain(
      "/from/caller/task.md",
    );
    expect(section(result.out, "===== alpha =====")).toContain("X=one");
    expect(section(result.out, "===== alpha =====")).not.toContain("dry-run X");
    expect(section(result.out, "===== beta =====")).not.toContain("X=");
    const inventory = section(
      result.out,
      "===== top inventory: top/initial/alpha =====",
    );
    expect(inventory).toContain("TASKFILE = /from/caller/task.md");
    expect(inventory).toContain("EXTRA = none (default)");
    const shared = section(
      result.out,
      "===== include graph: include/rules/shared =====",
    );
    expect(shared).toContain("top/initial/alpha");
    expect(shared).toContain("top/initial/beta");
    const intersection = shared
      .split("\n")
      .find((line) => line.startsWith("intersection:"));
    const superset = shared
      .split("\n")
      .find((line) => line.startsWith("superset:"));
    expect(intersection).not.toContain("X");
    expect(superset).toContain("X");
  }, 60_000);
});
