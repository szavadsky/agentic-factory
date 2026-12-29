import { describe, expect, it } from "bun:test";
import path from "node:path";
import {
  analyzePromptTree,
  defs,
  findingsOf,
  promptTree,
} from "./prompt-contract-helpers.js";

const tree = promptTree("prompt-contract-budgets-");
const { write } = tree;

const top = (variant: string, name: string, body = "Do TASKFILE in W.") =>
  write(`prompts/top/${variant}/${name}.md`, `${body}\n${defs()}`);

/** A variant body that renders well past a 500-byte budget. */
const LONG = `Again TASKFILE ${"again ".repeat(120)}`;

const analyze = (
  options: Parameters<typeof analyzePromptTree>[1] = {},
): ReturnType<typeof analyzePromptTree>["findings"] =>
  analyzePromptTree(tree.root, options).findings;

const budget = (options: Parameters<typeof analyzePromptTree>[1]) =>
  findingsOf(analyze(options), "budget");

describe("prompt contract: budgets, fields and variants", () => {
  it("fails a rendered variant over its budget", () => {
    top("initial", "alpha");
    expect(budget({ budgets: { alpha: 5 } })).toContainEqual(
      expect.stringContaining("over its 5 budget"),
    );
  });

  it("measures a message against its own entry and requires none of it", () => {
    top("messages", "note");
    top("messages", "other");
    const messages = budget({ budgets: { note: 5 }, requireBudgets: true });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("rendered top/messages/note is");
    expect(messages[0]).toContain("over its 5 budget");
  });

  it("fails a resumed-denovo budget above its agent's initial budget", () => {
    top("initial", "alpha");
    top("resumed-denovo", "alpha");
    expect(
      budget({ budgets: { alpha: 500, "alpha/resumed-denovo": 900 } }),
    ).toContainEqual(expect.stringContaining("above alpha's initial budget"));
  });

  it("fails a resumed-denovo render over the initial budget with no denovo entry", () => {
    top("initial", "alpha");
    top("resumed-denovo", "alpha", LONG);
    const messages = budget({ budgets: { alpha: 500 } });
    expect(messages).toContainEqual(
      expect.stringMatching(
        /^top\/resumed-denovo\/alpha .*over its 500 budget/,
      ),
    );
    expect(messages.join("\n")).not.toContain("top/initial/alpha ");
  });

  it("requires a resumed-denovo budget entry of its own when budgets are required", () => {
    top("initial", "alpha");
    top("resumed-denovo", "alpha");
    expect(
      budget({ budgets: { alpha: 500 }, requireBudgets: true }),
    ).toContainEqual(
      expect.stringMatching(
        /^top\/resumed-denovo\/alpha .*no budget entry "alpha\/resumed-denovo"/,
      ),
    );
  });

  it("names the overlay's share of an over-budget render", () => {
    top("initial", "alpha");
    write("overlay/top/initial/alpha.addendum.md", "x".repeat(600));
    write("overlay/top/resumed-denovo/alpha.md", `${LONG}\n${defs()}`);
    const shippedLayers = [{ dir: path.join(tree.root, "prompts") }];
    const layers = [{ dir: path.join(tree.root, "overlay") }, ...shippedLayers];
    const messages = budget({ layers, shippedLayers, budgets: { alpha: 500 } });
    const message = (identity: string): string =>
      messages.find((line) => line.startsWith(`${identity} `))!;

    const [, total, share, shipped] =
      /is (\d+) bytes.*share is (\d+) bytes.*render (\d+)/.exec(
        message("top/initial/alpha"),
      )!;
    expect(Number(share)).toBeGreaterThanOrEqual(600);
    expect(Number(shipped)).toBeLessThan(500);
    expect(Number(total) - Number(share)).toBe(Number(shipped));
    // A variant only the overlay ships is the overlay's in full.
    const [, size, all] = /is (\d+) bytes.*share is all (\d+) bytes/.exec(
      message("top/resumed-denovo/alpha"),
    )!;
    expect(all).toBe(size);
  });

  it("fails field files that are orphaned or do not render, naming their file", () => {
    top("initial", "alpha");
    write("prompts/include/fields/task/ghost.md", "Ghost field.\n");
    write("prompts/include/fields/task/slug.md", "Broken {{ nope }}\n");
    const findings = analyze();
    for (const [field, message] of [
      ["ghost", "orphan field file"],
      ["slug", "rendering field file"],
    ] as const) {
      expect(findings).toContainEqual(
        expect.objectContaining({
          rule: "field-bijection",
          file: path.join(tree.root, `prompts/include/fields/task/${field}.md`),
          message: expect.stringContaining(message),
        }),
      );
    }
  });

  it("fails a field file naming a value some turn is refused, naming both", () => {
    top("initial", "alpha");
    write(
      "prompts/include/fields/outcome/ending.ending.md",
      '{% if offered contains "integrate" %}`integrate`{% endif %}, or do-not-integrate on last-call reviews.\n',
    );
    write(
      "prompts/include/fields/outcome/verdict.md",
      '`approve`{% if offered contains "changes" %} or `changes`{% endif %}; unchanged otherwise.\n',
    );
    write(
      "prompts/include/fields/outcome/qa.verdict.md",
      '`accept`{% unless offered contains "changes" %}, never `changes`{% endunless %}.\n',
    );
    const refused = analyze()
      .filter((finding) => finding.message.includes("not offered"))
      .map(({ file, message }) => ({ file, message }));
    expect(refused).toEqual(
      [
        ["ending.ending", "do-not-integrate"],
        ["qa.verdict", "changes"],
      ].map(([field, value]) => ({
        file: path.join(
          tree.root,
          `prompts/include/fields/outcome/${field}.md`,
        ),
        message: expect.stringContaining(`field "${field}" names "${value}"`),
      })),
    );
  });

  it("re-evaluates a field render when an included partial changes", () => {
    top("initial", "alpha");
    write(
      "prompts/include/fields/task/slug.md",
      "{% include 'rules/partial' %}\n",
    );
    write("prompts/include/rules/partial.md", "A slug.\n");
    const slugFailures = () =>
      findingsOf(analyze(), "field-bijection").filter(
        (line) =>
          line.includes("include/fields/task/slug.md") &&
          /failed|rendering/.test(line),
      );
    expect(slugFailures()).toEqual([]);
    write("prompts/include/rules/partial.md", "Broken {{ nope }}.\n");
    expect(slugFailures()).not.toEqual([]);
  });

  it("fails a resumed variant with no initial or messages counterpart", () => {
    top("resumed", "ghost");
    expect(findingsOf(analyze(), "top-shape")).toContainEqual(
      expect.stringContaining("no top/initial or top/messages counterpart"),
    );
  });
});
