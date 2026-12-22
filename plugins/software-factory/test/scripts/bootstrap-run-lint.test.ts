import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  bootstrapRunProblems,
  shakedownZeroCostProblems,
} from "../../scripts/bootstrap-run-lint.js";
import { requiredAliases } from "../../src/kernel/preflight/required-aliases.js";
import { loadConfigs } from "../../src/kernel/config.js";
import type { AliasConfig } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";

function treeWith(files: Record<string, string>): string {
  const tree = makeTmp("factory-bootstrap-run-");
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(tree, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return tree;
}

/** A run config naming every alias the default flows require. */
function completeRun(tree: string): string {
  const aliases = [...requiredAliases(loadConfigs(tree).process).keys()];
  return `aliases:\n${aliases.map((a) => `  ${a}: { harness: fake, model: m }`).join("\n")}\n`;
}

describe("bootstrapRunProblems", () => {
  it("is silent on a tree without a run library", () => {
    expect(bootstrapRunProblems(treeWith({ "other.txt": "x" }))).toEqual([]);
  });

  it("accepts a library whose child extends a complete base", () => {
    const empty = treeWith({});
    const tree = treeWith({
      "bootstrap/run/base.yaml": completeRun(empty),
      "bootstrap/run/child.yaml": "extends: base.yaml\n",
    });
    expect(bootstrapRunProblems(tree)).toEqual([]);
  });

  it("names a file that violates the run schema", () => {
    const tree = treeWith({ "bootstrap/run/broken.yaml": "aliases: 7\n" });
    const problems = bootstrapRunProblems(tree);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("bootstrap/run/broken.yaml");
  });

  it("names a file whose extends target is missing", () => {
    const tree = treeWith({
      "bootstrap/run/child.yaml": "extends: nowhere.yaml\n",
    });
    const problems = bootstrapRunProblems(tree);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("bootstrap/run/child.yaml");
  });

  it("names an alias the flows require that the run config omits", () => {
    const tree = treeWith({
      "bootstrap/run/partial.yaml":
        "aliases:\n  implementer: { harness: fake, model: m }\n",
    });
    expect(bootstrapRunProblems(tree)).toContain(
      'bootstrap run lint: bootstrap/run/partial.yaml: aliases.architect: required by boundary step "architect" but missing',
    );
  });
});

describe("shakedownZeroCostProblems", () => {
  const contract = {
    harness: "oc",
    freePool: "free-pool",
    fallbackPool: "go-pool",
    freeModelPrefix: "oc/",
  };
  const freeAssess: AliasConfig = {
    harness: "oc",
    model: "oc/model-free",
    subscription: "free-pool",
    fallbacks: [{ model: "oc-go/model", subscription: "go-pool" }],
  };

  it("accepts a free primary with a go-pool fallback", () => {
    expect(shakedownZeroCostProblems({ assess: freeAssess }, contract)).toEqual(
      [],
    );
  });

  it("names a paid primary on another harness", () => {
    const assess: AliasConfig = {
      harness: "paid-harness",
      model: "paid/model",
      subscription: "paid-pool",
      fallbacks: [
        {
          harness: "paid-harness",
          model: "paid/model",
          subscription: "paid-pool",
        },
      ],
    };
    const problems = shakedownZeroCostProblems({ assess }, contract);
    expect(problems.some((p) => p.includes("aliases.assess"))).toBe(true);
    expect(problems.some((p) => p.includes('"paid-harness"'))).toBe(true);
  });

  it("names a fallback on a pool other than the fallback pool", () => {
    const assess: AliasConfig = {
      ...freeAssess,
      fallbacks: [{ model: "oc-go/model", subscription: "paid-pool" }],
    };
    const problems = shakedownZeroCostProblems({ assess }, contract);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("aliases.assess tier 1");
    expect(problems[0]).toContain("go-pool");
  });

  it("names a fallback with no subscription", () => {
    const assess: AliasConfig = {
      ...freeAssess,
      fallbacks: [{ model: "oc-go/model" }],
    };
    const problems = shakedownZeroCostProblems({ assess }, contract);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("aliases.assess tier 1");
  });
});
