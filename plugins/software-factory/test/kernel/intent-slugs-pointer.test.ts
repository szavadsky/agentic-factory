import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { architectDeliveryFindings } from "../../src/kernel/delivery-status.js";
import {
  parseIntentSlugs,
  resolveGoalIntent,
} from "../../src/kernel/intent-slugs.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { ArtifactStore } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  archOutcome,
  COMPLETE_STATUS,
  INTENT,
} from "./intent-slugs-fixtures.js";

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
      removeTreeSync(root);
    }
  });

  it("resolves a one-line pointer note to its named source", async () => {
    const note = "Build as specified in `INTENT.md`.";
    const { root, checkout, store } = await pointerSetup(note, {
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
      removeTreeSync(root);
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
      removeTreeSync(root);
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
      removeTreeSync(root);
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
      removeTreeSync(root);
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
      removeTreeSync(root);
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
      removeTreeSync(root);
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
      removeTreeSync(root);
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
      removeTreeSync(root);
    }
  });
});
