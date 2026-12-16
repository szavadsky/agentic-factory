import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { treeFile } from "../helpers/run-configs.js";
import { makeTmp } from "../helpers/tmp.js";
import { validateFile } from "../../src/cli/commands.js";
import { packageRoot } from "../../src/kernel/config.js";
import { architectDeliveryFindings } from "../../src/kernel/delivery-status.js";
import {
  intentProse,
  linkedIntentSlugs,
  parseIntentSlugs,
  resolveGoalIntent,
  unannotatedSections,
} from "../../src/kernel/intent-slugs.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { ArtifactStore, Outcome } from "../../src/kernel/types.js";
import { writeRecordOutcome } from "./outcome-fixtures.js";

const INTENT = [
  "# Factory",
  "",
  "- [[KernelCore]] The kernel is deterministic.",
  "- [[ctxOnly:ModelEconomics]] Costs vary.",
  "",
  "## Status [[ctxOnly:StatusSection]]",
  "",
  "- [[StatusAndDashboard]] The dashboard renders rows.",
  "- [[StatusAndDashboard]] A repeated annotation stays first.",
].join("\n");

const COMPLETE_STATUS = [
  "- KernelCore — satisfied: src/kernel",
  "- StatusAndDashboard — satisfied: src/status",
].join("\n");

function archOutcome(): Outcome {
  return {
    status: "done",
    summary: "planned",
    concerns: [],
    forward: [],
    decision: "continue",
  };
}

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

const POINTER_INTENT = [
  "# Goal: full — everything in INTENT.md built, tested and documented",
  "",
  "Review intent file (`INTENT.md` at the repo root, source of truth) and make sure everything specified in intent is built.",
  "",
  "Footnote: `GAPS.md` lists known gaps.",
].join("\n");

describe("pointer intent slugs", () => {
  async function pointerSetup(
    pointer: string,
    referenced?: { rel: string; body: string },
  ): Promise<{
    root: string;
    checkout: string;
    store: ReturnType<typeof createFolderStore>;
  }> {
    const root = makeTmp("pointer-slugs-");
    const checkout = path.join(root, "repo");
    fs.mkdirSync(checkout, { recursive: true });
    if (referenced) {
      const target = path.join(checkout, referenced.rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, referenced.body, "utf8");
    }
    const store = createFolderStore(path.join(root, "goal"), undefined, {});
    await store.ensureLayout();
    await store.writeFile("intent.md", pointer);
    return { root, checkout, store };
  }

  async function pointerFindings(
    store: ArtifactStore,
    checkout: string,
    status: string,
  ): Promise<string[]> {
    await store.writeFile("delivery-status.md", status);
    return architectDeliveryFindings(store, archOutcome(), {
      checkout,
    });
  }

  it("parses slugs from the referenced file when intent.md is a pointer", async () => {
    const { root, checkout, store } = await pointerSetup(POINTER_INTENT, {
      rel: "INTENT.md",
      body: INTENT,
    });
    try {
      const resolved = await resolveGoalIntent(store, { checkout });
      expect(resolved).toEqual({
        kind: "pointer",
        path: "INTENT.md",
        text: INTENT,
        slugs: parseIntentSlugs(INTENT),
      });
      await expect(
        pointerFindings(store, checkout, COMPLETE_STATUS),
      ).resolves.toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects an unknown slug against the referenced file", async () => {
    const { root, checkout, store } = await pointerSetup(POINTER_INTENT, {
      rel: "INTENT.md",
      body: INTENT,
    });
    try {
      await expect(
        pointerFindings(
          store,
          checkout,
          `${COMPLETE_STATUS}\n- Nope — satisfied: src/nope`,
        ),
      ).resolves.toEqual(['delivery-status.md:3: unknown intent slug "Nope"']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports a missing referenced file as a validation finding rather than an empty slug set", async () => {
    const { root, checkout, store } = await pointerSetup(
      "# Goal\n\nBuild as specified in `MISSING.md`.\n",
    );
    try {
      const resolved = await resolveGoalIntent(store, { checkout });
      expect(resolved.kind).toBe("missing-source");
      const findings = await pointerFindings(store, checkout, COMPLETE_STATUS);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toContain("MISSING.md");
      expect(findings[0]).not.toContain("unknown intent slug");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a pointer reference that escapes the checkout", async () => {
    const { root, checkout, store } = await pointerSetup(
      "# Goal\n\nBuild as specified in `../outside.md`.\n",
    );
    try {
      fs.writeFileSync(path.join(root, "outside.md"), INTENT, "utf8");
      const findings = await pointerFindings(store, checkout, COMPLETE_STATUS);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toContain("../outside.md");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps inline annotated goal intents on intent.md even when prose mentions a source", async () => {
    const inline = [
      "# Goal",
      "",
      "- [[InlineOnly]] Build as specified in `INTENT.md`.",
    ].join("\n");
    const { root, checkout, store } = await pointerSetup(inline, {
      rel: "INTENT.md",
      body: INTENT,
    });
    try {
      const resolved = await resolveGoalIntent(store, { checkout });
      expect(resolved.kind).toBe("inline");
      await expect(
        pointerFindings(
          store,
          checkout,
          "- InlineOnly — satisfied: src/inline",
        ),
      ).resolves.toEqual([]);
      const findings = await pointerFindings(
        store,
        checkout,
        "- InlineOnly — satisfied: src/inline\n- KernelCore — satisfied: src/kernel",
      );
      expect(findings).toEqual([
        'delivery-status.md:2: unknown intent slug "KernelCore"',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("follows relative linked intent files in link order", async () => {
    const { root, checkout, store } = await pointerSetup(POINTER_INTENT);
    try {
      const central = [
        "# Intent",
        "",
        "- [Core](intent/core.md)",
        "- [More](./intent/more.md)",
      ].join("\n");
      const core = [
        "# Core",
        "",
        "- [[KernelCore]] The kernel is deterministic.",
      ].join("\n");
      const more = [
        "# More",
        "",
        "- [[ctxOnly:ModelEconomics]] Costs vary.",
      ].join("\n");
      fs.writeFileSync(path.join(checkout, "INTENT.md"), central, "utf8");
      fs.mkdirSync(path.join(checkout, "intent"), { recursive: true });
      fs.writeFileSync(path.join(checkout, "intent", "core.md"), core, "utf8");
      fs.writeFileSync(path.join(checkout, "intent", "more.md"), more, "utf8");
      const resolved = await resolveGoalIntent(store, { checkout });
      expect(resolved).toEqual({
        kind: "pointer",
        path: "INTENT.md",
        text: central,
        slugs: [
          { slug: "KernelCore", ctxOnly: false, heading: "Core" },
          { slug: "ModelEconomics", ctxOnly: true, heading: "More" },
        ],
      });
      await expect(
        pointerFindings(
          store,
          checkout,
          "- KernelCore — satisfied: src/kernel",
        ),
      ).resolves.toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips a missing linked intent file and collects slugs from present ones", async () => {
    const central = [
      "# Intent",
      "",
      "- [Core](intent/core.md)",
      "- [Missing](intent/missing.md)",
    ].join("\n");
    const core = [
      "# Core",
      "",
      "- [[KernelCore]] The kernel is deterministic.",
    ].join("\n");
    const { root, checkout, store } = await pointerSetup(POINTER_INTENT, {
      rel: "INTENT.md",
      body: central,
    });
    try {
      fs.mkdirSync(path.join(checkout, "intent"), { recursive: true });
      fs.writeFileSync(path.join(checkout, "intent", "core.md"), core, "utf8");
      const resolved = await resolveGoalIntent(store, { checkout });
      expect(resolved).toEqual({
        kind: "pointer",
        path: "INTENT.md",
        text: central,
        slugs: [{ slug: "KernelCore", ctxOnly: false, heading: "Core" }],
      });
      await expect(
        pointerFindings(
          store,
          checkout,
          "- KernelCore — satisfied: src/kernel",
        ),
      ).resolves.toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips a linked intent file that escapes the checkout", async () => {
    const central = ["# Intent", "", "- [Outside](../outside.md)"].join("\n");
    const { root, checkout, store } = await pointerSetup(POINTER_INTENT, {
      rel: "INTENT.md",
      body: central,
    });
    try {
      fs.writeFileSync(path.join(root, "outside.md"), INTENT, "utf8");
      const resolved = await resolveGoalIntent(store, { checkout });
      expect(resolved).toEqual({
        kind: "pointer",
        path: "INTENT.md",
        text: central,
        slugs: [],
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
