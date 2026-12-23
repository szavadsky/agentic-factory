import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { PromptContractFinding } from "../../src/kernel/prompt-contract-types.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";
import { analyzePromptTree, defs } from "./prompt-contract-helpers.js";

setDefaultTimeout(30_000);

let root: string;

beforeEach(() => {
  root = makeTmp("prompt-contract-budgets-");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(relative: string, text: string): void {
  writeTmpFile(root, relative, text);
}

describe("prompt contract: budgets, fields and variants", () => {
  it("fails a rendered variant over its budget", () => {
    write("prompts/top/initial/alpha.md", `Do TASKFILE in W.\n${defs()}`);
    const findings = analyzePromptTree(root, {
      budgets: { alpha: 5 },
    }).findings;
    expect(
      findings.some(
        (finding) =>
          finding.rule === "budget" &&
          finding.message.includes("over its 5 budget"),
      ),
    ).toBe(true);
  });

  it("measures a message against its own entry and requires none of it", () => {
    write("prompts/top/messages/note.md", `Do TASKFILE in W.\n${defs()}`);
    write("prompts/top/messages/other.md", `Do TASKFILE in W.\n${defs()}`);
    const messages = analyzePromptTree(root, {
      budgets: { note: 5 },
      requireBudgets: true,
    })
      .findings.filter((finding) => finding.rule === "budget")
      .map((finding) => finding.message);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("rendered top/messages/note is");
    expect(messages[0]).toContain("over its 5 budget");
  });

  it("fails a resumed-denovo budget above its agent's initial budget", () => {
    write("prompts/top/initial/alpha.md", `Do TASKFILE in W.\n${defs()}`);
    write(
      "prompts/top/resumed-denovo/alpha.md",
      `Again TASKFILE in W.\n${defs()}`,
    );
    const findings = analyzePromptTree(root, {
      budgets: { alpha: 500, "alpha/resumed-denovo": 900 },
    }).findings;
    expect(
      findings.some(
        (finding) =>
          finding.rule === "budget" &&
          finding.message.includes("above alpha's initial budget"),
      ),
    ).toBe(true);
  });

  it("fails field files that are orphaned or do not render, naming their file", () => {
    write("prompts/top/initial/alpha.md", `Do TASKFILE.\n${defs()}`);
    write("prompts/include/fields/task/ghost.md", "Ghost field.\n");
    write("prompts/include/fields/task/slug.md", "Broken {{ nope }}\n");
    const findings = analyzePromptTree(root).findings;
    const ghostFile = path.join(root, "prompts/include/fields/task/ghost.md");
    const slugFile = path.join(root, "prompts/include/fields/task/slug.md");
    expect(
      findings.some(
        (finding) =>
          finding.rule === "field-bijection" &&
          finding.file === ghostFile &&
          finding.message.includes("orphan field file"),
      ),
    ).toBe(true);
    expect(
      findings.some(
        (finding) =>
          finding.rule === "field-bijection" &&
          finding.file === slugFile &&
          finding.message.includes("rendering field file"),
      ),
    ).toBe(true);
  });

  it("fails a resumed-denovo render over the initial budget with no denovo entry", () => {
    write("prompts/top/initial/alpha.md", `Do TASKFILE in W.\n${defs()}`);
    write(
      "prompts/top/resumed-denovo/alpha.md",
      `Again TASKFILE ${"again ".repeat(120)}\n${defs()}`,
    );
    const findings = analyzePromptTree(root, {
      budgets: { alpha: 500 },
    }).findings.filter((finding) => finding.rule === "budget");
    expect(
      findings.some(
        (finding) =>
          finding.identity === "top/resumed-denovo/alpha" &&
          finding.message.includes("over its 500 budget"),
      ),
    ).toBe(true);
    expect(
      findings.some((finding) => finding.identity === "top/initial/alpha"),
    ).toBe(false);
  });

  it("names the overlay's share of an over-budget render", () => {
    write("prompts/top/initial/alpha.md", `Do TASKFILE in W.\n${defs()}`);
    write("overlay/top/initial/alpha.addendum.md", "x".repeat(600));
    write(
      "overlay/top/resumed-denovo/alpha.md",
      `Again TASKFILE ${"again ".repeat(120)}\n${defs()}`,
    );
    const shippedLayers = [{ dir: path.join(root, "prompts") }];
    const layers = [{ dir: path.join(root, "overlay") }, ...shippedLayers];
    const messages = (identity: string): string[] =>
      analyzePromptTree(root, {
        layers,
        shippedLayers,
        budgets: { alpha: 500 },
      })
        .findings.filter(
          (finding) =>
            finding.rule === "budget" && finding.identity === identity,
        )
        .map((finding) => finding.message);

    const [appended] = messages("top/initial/alpha");
    const [, total, share, shipped] =
      /is (\d+) bytes.*share is (\d+) bytes.*render (\d+)/.exec(appended!)!;
    expect(Number(share)).toBeGreaterThanOrEqual(600);
    expect(Number(shipped)).toBeLessThan(500);
    expect(Number(total) - Number(share)).toBe(Number(shipped));

    // A variant only the overlay ships is the overlay's in full.
    const [added] = messages("top/resumed-denovo/alpha");
    const [, size, all] = /is (\d+) bytes.*share is all (\d+) bytes/.exec(
      added!,
    )!;
    expect(all).toBe(size);
  });

  it("fails a schema field with no field file", () => {
    write("prompts/top/initial/alpha.md", `Do TASKFILE.\n${defs()}`);
    write("prompts/include/fields/task/slug.md", "A slug.\n");
    const findings = analyzePromptTree(root).findings;
    expect(
      findings.some(
        (finding) =>
          finding.rule === "field-bijection" &&
          finding.message.includes("missing field file include/fields/task/"),
      ),
    ).toBe(true);
  });

  it("fails a resumed variant with no initial or messages counterpart", () => {
    write("prompts/top/resumed/ghost.md", `Do TASKFILE.\n${defs()}`);
    const findings = analyzePromptTree(root).findings;
    expect(
      findings.some(
        (finding) =>
          finding.rule === "top-shape" &&
          finding.message.includes(
            "no top/initial or top/messages counterpart",
          ),
      ),
    ).toBe(true);
  });

  it("requires a resumed-denovo budget entry of its own when budgets are required", () => {
    write("prompts/top/initial/alpha.md", `Do TASKFILE in W.\n${defs()}`);
    write(
      "prompts/top/resumed-denovo/alpha.md",
      `Again TASKFILE in W.\n${defs()}`,
    );
    const findings = analyzePromptTree(root, {
      budgets: { alpha: 500 },
      requireBudgets: true,
    }).findings;
    expect(
      findings.some(
        (finding) =>
          finding.rule === "budget" &&
          finding.identity === "top/resumed-denovo/alpha" &&
          finding.message.includes('no budget entry "alpha/resumed-denovo"'),
      ),
    ).toBe(true);
  });

  it("fails a stack with no field files on the schema side of the bijection", () => {
    write("prompts/top/initial/alpha.md", `Do TASKFILE.\n${defs()}`);
    const findings = analyzePromptTree(root).findings;
    expect(
      findings.some(
        (finding) =>
          finding.rule === "field-bijection" &&
          finding.message.includes("missing field file include/fields/task/"),
      ),
    ).toBe(true);
  });

  it("re-evaluates a field render when an included partial changes", () => {
    write("prompts/top/initial/alpha.md", `Do TASKFILE.\n${defs()}`);
    write(
      "prompts/include/fields/task/slug.md",
      "{% include 'rules/partial' %}\n",
    );
    write("prompts/include/rules/partial.md", "A slug.\n");
    const slugFile = path.join(root, "prompts/include/fields/task/slug.md");
    const isSlugFieldFinding = (finding: PromptContractFinding): boolean =>
      finding.rule === "field-bijection" &&
      (finding.file === slugFile ||
        finding.message.includes("include/fields/task/slug.md"));
    expect(analyzePromptTree(root).findings.some(isSlugFieldFinding)).toBe(
      false,
    );
    write("prompts/include/rules/partial.md", "Broken {{ nope }}.\n");
    const findings = analyzePromptTree(root).findings;
    expect(
      findings.some(
        (finding) =>
          isSlugFieldFinding(finding) &&
          (finding.message.includes("failed") ||
            finding.message.includes("rendering")),
      ),
    ).toBe(true);
  });
});
