import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  type DocLinkProblem,
  docLinkProblems,
} from "../../scripts/doc-links.js";
import { runLintGate } from "../../scripts/lint.js";
import { MANIFEST } from "../../scripts/plugin-manifest.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";
import { stubTools } from "./lint-helpers.js";

const PACKAGE = path.join(import.meta.dir, "..", "..");
const LINT_GATE = path.join(PACKAGE, "scripts", "lint.ts");

function fixture(files: Record<string, string>): string {
  const root = makeTmp("doc-links-");
  for (const [rel, content] of Object.entries(files)) {
    writeTmpFile(root, rel, content);
  }
  return root;
}

function problems(files: Record<string, string>): DocLinkProblem[] {
  const root = fixture(files);
  try {
    return docLinkProblems(root, path.join(root, "plugins/software-factory"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function linksOf(found: DocLinkProblem[]): string[] {
  return found.map((problem) => problem.link).sort();
}

const REQUIRED = {
  "README.md": "# Root\n",
  "docs/pitch.md": "# Pitch\n",
  "docs/actors.svg": "<svg/>\n",
};

describe("doc links", () => {
  it("resolves the root, plugin, pitch and SVG links", () => {
    expect(
      problems({
        ...REQUIRED,
        "CONTRIBUTING.md": "[ideology](docs/ideology.md)\n",
        "INTENT.md": "# Intent\n",
        "docs/pitch.md": "![actors](actors.svg)\n[ideology](ideology.md)\n",
        "docs/ideology.md": "[intent](../INTENT.md)\n",
        "plugins/software-factory/README.md":
          "[skill](skills/run-factory/SKILL.md)\n[templates](docs/prompt-templates.md)\n",
        "plugins/software-factory/skills/run-factory/SKILL.md":
          "[kernel](kernel.md)\n",
        "plugins/software-factory/skills/run-factory/kernel.md": "# Kernel\n",
        "plugins/software-factory/docs/prompt-templates.md":
          "[prompts](../prompts/)\n",
        "plugins/software-factory/prompts/README.md": "# Prompts\n",
        "plugins/self-improve/README.md": "# Self improve\n",
      }),
    ).toEqual([]);
  });

  it("reports a missing target and an image that is not local", () => {
    const found = problems({
      ...REQUIRED,
      "README.md": "[gone](docs/gone.md)\n",
      "docs/pitch.md":
        "![remote](https://example.com/actors.svg)\n![local](actors.svg)\n",
      "plugins/x/README.md": "# X\n",
    });
    expect(linksOf(found)).toEqual([
      "docs/gone.md",
      "https://example.com/actors.svg",
    ]);
    expect(found.map((problem) => problem.reason).sort()).toEqual([
      "image target is not local",
      "missing target",
    ]);
  });

  it("ignores links in fenced and inline code and fragment-only links", () => {
    expect(
      problems({
        "README.md": [
          "# Root",
          "",
          "```md",
          "[gone](nope.md)",
          "```",
          "",
          "`[also gone](nope.md)`",
          "",
          "[section](#root)",
          "",
        ].join("\n"),
      }),
    ).toEqual([]);
  });

  it("requires the root README, the pitch and its SVG", () => {
    const found = problems({ "plugins/x/README.md": "# X\n" });
    expect(linksOf(found)).toEqual([
      "README.md",
      "docs/actors.svg",
      "docs/pitch.md",
    ]);
    expect(
      found.every((problem) => problem.reason === "required doc is missing"),
    ).toBe(true);
  });

  it("checks every plugin's docs, not only the factory package", () => {
    const found = problems({
      ...REQUIRED,
      "plugins/software-factory/README.md": "# Factory\n",
      "plugins/self-improve/README.md": "[gone](missing.md)\n",
    });
    expect(linksOf(found)).toEqual(["missing.md"]);
  });

  it("reports broken relative links in INTENT.md and docs/intent/<area>.md", () => {
    const found = problems({
      ...REQUIRED,
      "INTENT.md": "[gone](docs/intent/missing.md)\n",
      "docs/intent/area.md": "[gone](missing2.md)\n",
      "plugins/software-factory/README.md": "# Factory\n",
      "plugins/self-improve/README.md": "# Self improve\n",
    });
    expect(linksOf(found)).toEqual(["docs/intent/missing.md", "missing2.md"]);
    expect(found.every((problem) => problem.reason === "missing target")).toBe(
      true,
    );
  });
});

/**
 * The lint gate on `root`. A tree root here replaces any FACTORY_TREE_ROOT the
 * test runner carries; an empty value makes the gate discover its tree.
 */
function gate(root: string, tree?: string): { code: number; output: string } {
  const env: Record<string, string | undefined> = {
    ...process.env,
    FACTORY_TREE_ROOT: tree ?? "",
  };
  const result = spawnSync(process.execPath, [LINT_GATE, root], {
    encoding: "utf8",
    env,
  });
  return {
    code: result.status ?? -1,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

/**
 * The lint gate on `root`, in-process. The env override wraps a synchronous
 * call, so no other test can observe it.
 */
function gateLocal(
  root: string,
  tree?: string,
): { code: number; output: string } {
  const prev = process.env.FACTORY_TREE_ROOT;
  process.env.FACTORY_TREE_ROOT = tree ?? "";
  try {
    return runLintGate(root);
  } finally {
    if (prev === undefined) delete process.env.FACTORY_TREE_ROOT;
    else process.env.FACTORY_TREE_ROOT = prev;
  }
}

const GATE_TREE = {
  "README.md":
    "# Root\n[pitch](docs/pitch.md)\n[contributing](CONTRIBUTING.md)\n",
  "CONTRIBUTING.md": "[ideology](docs/ideology.md)\n",
  "docs/pitch.md": "![actors](actors.svg)\n[ideology](ideology.md)\n",
  "docs/ideology.md": "# Ideology\n",
  "docs/actors.svg": "<svg/>\n",
  "plugins/fixture-plugin/README.md": "[pitch](../../docs/pitch.md)\n",
  [MANIFEST]: JSON.stringify({ name: "fixture-plugin" }),
};

describe("doc links in the lint gate", () => {
  it("fails the gate, not just the check, when a doc target disappears", () => {
    const root = fixture(GATE_TREE);
    try {
      stubTools(root);
      const green = gateLocal(root);
      expect(green.code).toBe(0);
      expect(green.output).not.toContain("doc links:");

      fs.rmSync(path.join(root, "docs/actors.svg"));
      const red = gateLocal(root);

      expect(red.code).toBe(1);
      expect(red.output).toContain("doc links:");
      expect(red.output).toContain("docs/pitch.md");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("reads FACTORY_TREE_ROOT when the gate runs from a promoted package", () => {
    const tree = fixture(GATE_TREE);
    const pkg = fixture({
      [MANIFEST]: JSON.stringify({ name: "fixture-package" }),
    });
    try {
      stubTools(pkg);
      expect(gate(pkg, tree).code).toBe(0);

      fs.rmSync(path.join(tree, "docs/actors.svg"));
      const red = gate(pkg, tree);

      expect(red.code).toBe(1);
      expect(red.output).toContain("doc links:");
      expect(red.output).toContain("docs/pitch.md");
    } finally {
      fs.rmSync(tree, { recursive: true, force: true });
      fs.rmSync(pkg, { recursive: true, force: true });
    }
  }, 30_000);
});
