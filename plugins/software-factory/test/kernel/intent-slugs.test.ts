import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { treeFile } from "../../scripts/tree-file.js";
import { makeTmp } from "../helpers/tmp.js";
import { validateFile } from "../../src/cli/commands.js";
import { packageRoot } from "../../src/kernel/config.js";
import {
  intentProse,
  linkedIntentSlugs,
  parseIntentSlugs,
  unannotatedSections,
} from "../../src/kernel/intent-slugs.js";
import { COMPLETE_STATUS, INTENT } from "./intent-slugs-fixtures.js";
import { writeRecordOutcome } from "./outcome-fixtures.js";

describe("unannotatedSections", () => {
  it("lists only unannotated sections beside annotated siblings, heading cleaned", () => {
    const md = [
      "# Kernel [[KernelCore]]",
      "Runs the loop.",
      "## Status ##",
      "Shows delivery.",
      "## Ops",
      "Pages the owner.",
      "## Gates [[GateChecks]]",
      "Gate detail.",
    ].join("\n");
    expect(unannotatedSections(md)).toEqual(["Status", "Ops"]);
    expect(
      unannotatedSections(md.replace("Shows delivery.", "[[Status]] Shows.")),
    ).toEqual(["Ops"]);
  });

  it("skips a heading with no prose, a body annotation's section and prose before the first heading", () => {
    const md = [
      "Preamble with no heading.",
      "# Empty",
      "",
      "# Body",
      "Text [[ctxOnly:Background]] here.",
      "# Open",
      "Needs a slug.",
    ].join("\n");
    expect(unannotatedSections(md)).toEqual(["Open"]);
  });

  it("ends a section at the next heading of any level", () => {
    const md = [
      "# A",
      "[[One]] a.",
      "## A.1",
      "sub prose",
      "## A.2 [[Sibling]]",
      "sibling prose.",
      "# B",
      "[[Two]] b.",
    ].join("\n");
    expect(unannotatedSections(md)).toEqual(["A.1"]);
  });

  it("never treats the H1 title or prose before the first heading as a slice", () => {
    const md = [
      "Preamble prose.",
      "# Title",
      "Title context.",
      "## Body [[Slice]]",
      "Body prose.",
    ].join("\n");
    expect(unannotatedSections(md)).toEqual([]);
    expect(unannotatedSections("# Title\nTitle context.\n")).toEqual([]);
    expect(
      unannotatedSections(md.replace("# Title", "# Title [[TitleSlice]]")),
    ).toEqual([]);
  });

  it("requires an annotated sibling under the same parent heading", () => {
    const md = [
      "# Title",
      "Context.",
      "## Group",
      "Group prose.",
      "### One",
      "One prose.",
      "### Two [[TwoSlice]]",
      "Two prose.",
      "## Context",
      "Context prose.",
    ].join("\n");
    expect(unannotatedSections(md)).toEqual(["One"]);
    expect(
      unannotatedSections("# Title [[Title]]\nContext.\n## One\nOne prose.\n"),
    ).toEqual([]);
  });

  it("treats an empty annotation as none and returns [] for a fully annotated intent", () => {
    expect(
      unannotatedSections("# Title [[Title]]\ntext\n# Open\ntext [[ ]]\n"),
    ).toEqual(["Open"]);
    expect(unannotatedSections(INTENT)).toEqual([]);
  });

  it("finds no slice in the repo's real intents", () => {
    // The gate runs from a package-only export: the tree arrives in
    // FACTORY_TREE_ROOT, and an export with no tree named has no files to check.
    const intent = treeFile("INTENT.md");
    const sagaIntent = treeFile("plugins/self-improve/fixtures/saga/intent.md");
    if (intent === undefined || sagaIntent === undefined) return;
    const central = fs.readFileSync(intent, "utf8");
    expect(unannotatedSections(central)).toEqual([]);
    const linked = linkedIntentSlugs(intent, path.dirname(intent), central);
    expect(linked.files.length).toBeGreaterThan(0);
    for (const file of linked.files) {
      expect(unannotatedSections(fs.readFileSync(file.abs, "utf8"))).toEqual(
        [],
      );
    }
    expect(unannotatedSections(fs.readFileSync(sagaIntent, "utf8"))).toEqual(
      [],
    );
  });
});

describe("parseIntentSlugs", () => {
  it("parses slugs with ctxOnly flags and their section headings", () => {
    expect(parseIntentSlugs(INTENT)).toEqual([
      { slug: "KernelCore", ctxOnly: false, heading: "Factory" },
      { slug: "ModelEconomics", ctxOnly: true, heading: "Factory" },
      { slug: "StatusSection", ctxOnly: true, heading: "Status" },
      { slug: "StatusAndDashboard", ctxOnly: false, heading: "Status" },
    ]);
  });

  it("leaves the heading empty before the first heading and strips annotations from it", () => {
    const md = [
      "- [[Early]] no heading yet.",
      "# Titled [[ctxOnly:TitledNote]]",
      "- [[Late]] under the title.",
    ].join("\n");
    expect(parseIntentSlugs(md)).toEqual([
      { slug: "Early", ctxOnly: false, heading: "" },
      { slug: "TitledNote", ctxOnly: true, heading: "Titled" },
      { slug: "Late", ctxOnly: false, heading: "Titled" },
    ]);
  });

  it("counts a line-leading annotation wherever it sits, never a mid-line mention", () => {
    const md = [
      "# Goal",
      "",
      "[[Para]] Opens a paragraph.",
      "wrapped line [[Wrapped]] and",
      "[[WrappedStart]] begins a source line.",
      " [[Consecutive]] indented, no blank line before.",
      "  [[Indented]] after indent.",
      "- Mark a slice with `[[SliceSlug]]` or `[[ctxOnly:SliceSlug]]` in prose.",
      "- [[Item]] A list item.",
      "Prose mentioning [[Mid]] mid-line.",
    ].join("\n");
    expect(parseIntentSlugs(md).map((s) => s.slug)).toEqual([
      "Para",
      "WrappedStart",
      "Consecutive",
      "Indented",
      "Item",
    ]);
  });

  it("ignores empty annotations", () => {
    expect(parseIntentSlugs("nothing [[ ]] here [[]].")).toEqual([]);
  });
});

describe("linkedIntentSlugs", () => {
  it("returns linked intent files and excludes linked files outside an intent directory", () => {
    const root = makeTmp("linked-intent-slugs-");
    try {
      const slugless = "# Area\n\nProse with no slug annotation.\n";
      for (const rel of [
        "docs/intent/area.md",
        "intent/area.md",
        "docs/other.md",
      ]) {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, slugless);
      }
      const central = [
        "# Title",
        "",
        "- [Docs intent area](docs/intent/area.md)",
        "- [Intent area](intent/area.md)",
        "- [Other](docs/other.md)",
        "",
      ].join("\n");
      const intentAbs = path.join(root, "INTENT.md");
      fs.writeFileSync(intentAbs, central);
      expect(
        linkedIntentSlugs(intentAbs, root, central).files.map((f) => f.rel),
      ).toEqual(["docs/intent/area.md", "intent/area.md"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("intentProse", () => {
  it("ignores annotation placement and whitespace, never wording", () => {
    expect(intentProse("# Goal\n\n- [[A]] One.\n")).toBe(
      intentProse("# Goal\n\n- One."),
    );
    expect(intentProse("## Title [[ctxOnly:T]]\n\n[[A]] Text.\n")).toBe(
      intentProse("## Title\n\nText."),
    );
    expect(intentProse("[[A]] One.")).not.toBe(intentProse("[[A]] Two."));
  });
});

describe("factory validate delivery status", () => {
  const BLOCK = [
    "status: done",
    "summary: planned",
    "decision: continue",
    "concerns: []",
    "forward: []",
  ].join("\n");

  async function validateAgainst(
    intent: string | null,
    deliveryStatus: string | null = COMPLETE_STATUS,
  ): Promise<string[]> {
    const root = makeTmp("validate-slugs-");
    try {
      const goalDir = path.join(root, "group", "artifacts", "demo");
      fs.mkdirSync(goalDir, { recursive: true });
      if (intent !== null) {
        fs.writeFileSync(path.join(goalDir, "intent.md"), intent);
      }
      if (deliveryStatus !== null) {
        fs.writeFileSync(
          path.join(goalDir, "delivery-status.md"),
          deliveryStatus,
        );
      }
      const file = writeRecordOutcome(root, "group", "architect", BLOCK);
      const result = await validateFile(file, {
        step: "architect",
        repo: packageRoot,
      });
      return result.findings;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it("rejects a delivery row for a slug the intent never annotates", async () => {
    const findings = await validateAgainst(
      INTENT,
      `${COMPLETE_STATUS}\n- Nope — satisfied: src/nope`,
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('unknown intent slug "Nope"');
  });

  it("fails an architect outcome when delivery-status.md is missing", async () => {
    const findings = await validateAgainst(INTENT, null);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("delivery-status.md is missing");
  });

  it("accepts a delivery status with a row per annotated slug", async () => {
    expect(await validateAgainst(INTENT, COMPLETE_STATUS)).toEqual([]);
  });

  it("yields no findings when intent.md is absent and no file exists", async () => {
    expect(await validateAgainst(null, null)).toEqual([]);
  });
});
