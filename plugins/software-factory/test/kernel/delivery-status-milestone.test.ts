import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  architectDeliveryFindings,
  epicDeliveryFindings,
} from "../../src/kernel/delivery-status.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { Outcome } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";

const outcome = (decision: Outcome["decision"]): Outcome => ({
  status: "done",
  summary: "s",
  concerns: [],
  forward: [],
  decision,
});

/** A goal directory holding `files`, relative to it, and its store. */
function setup(files: Record<string, string>) {
  const root = makeTmp("delivery-status-milestone");
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return { root, store: createFolderStore(root, undefined, {}) };
}

const INTENT = "- [[Alpha]] a\n";

describe("delivery status against milestone sections", () => {
  const plan = [
    "## m2-shape — Shape",
    "",
    "- done: shaped",
    "- awaits: spike-x",
  ].join("\n");

  async function run(row: string, decision: Outcome["decision"]) {
    const { root, store } = setup({
      "intent.md": INTENT,
      "plan.md": plan,
      "delivery-status.md": row,
    });
    try {
      return await architectDeliveryFindings(store, outcome(decision));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it("accepts planned: <milestone slug> and still rejects an unknown slug", async () => {
    expect(await run("- Alpha — planned: `m2-shape`", "continue")).toEqual([]);
    const unknown = await run("- Alpha — planned: `m9-gone`", "continue");
    expect(unknown).toHaveLength(1);
    expect(unknown[0]).toMatch(/`m9-gone` is no task bullet or milestone/);
  });

  it("keeps an `awaits:` line inside the milestone blocking done", async () => {
    expect(await run("- Alpha — satisfied: a", "done")).toContain(
      "decision done while a milestone still awaits: - awaits: spike-x",
    );
  });

  it("resolves an epic row's planned milestone against its own plan", async () => {
    const { root, store } = setup({
      "plan.md": [
        "## Architect register",
        "",
        "- epic `alpha` | architect `subarchitect` | plan `epics/alpha.md` | scope `src/alpha/**` | opened i1 | active",
      ].join("\n"),
      "delivery-status.md": "- Alpha — in alpha: planned",
      "epics/alpha.md": "# Epic\n\n## a-shape — Shape\n\n- done: x\n",
      "epics/alpha/delivery-status.md": "- Alpha — planned: `a-shape` `a-gone`",
    });
    try {
      expect(
        await epicDeliveryFindings(store, "alpha", outcome("continue")),
      ).toEqual([
        'epics/alpha/delivery-status.md:1: "Alpha" planned: `a-gone` is no task bullet or milestone in epics/alpha.md',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("flags a reasonless milestone limit and accepts the same limit with a reason", async () => {
    const withLimit = (limitLine: string) =>
      ["## m2-shape — Shape", "", "- done: shaped", limitLine].join("\n");
    const bad = setup({
      "intent.md": INTENT,
      "plan.md": withLimit("- limits: keep old API"),
      "delivery-status.md": "- Alpha — planned: `m2-shape`",
    });
    const weak = setup({
      "intent.md": INTENT,
      "plan.md": withLimit("- limits: keep old API — preference"),
      "delivery-status.md": "- Alpha — planned: `m2-shape`",
    });
    const epicBad = setup({
      "plan.md": [
        "## Architect register",
        "",
        "- epic `alpha` | architect `subarchitect` | plan `epics/alpha.md` | scope `src/alpha/**` | opened i1 | active",
      ].join("\n"),
      "delivery-status.md": "- Alpha — in alpha: planned",
      "epics/alpha.md":
        "# Epic\n\n## a-shape — Shape\n\n- limits: no new dep\n",
      "epics/alpha/delivery-status.md": "- Alpha — planned: `a-shape`",
    });
    try {
      const badFindings = await architectDeliveryFindings(
        bad.store,
        outcome("continue"),
      );
      expect(badFindings).toEqual([
        'plan.md:4: milestone "m2-shape" `limits:` entry has no `— <reason>`',
      ]);
      expect(
        await architectDeliveryFindings(weak.store, outcome("continue")),
      ).toEqual([]);
      expect(
        await epicDeliveryFindings(epicBad.store, "alpha", outcome("continue")),
      ).toEqual([
        'epics/alpha.md:5: milestone "a-shape" `limits:` entry has no `— <reason>`',
      ]);
    } finally {
      fs.rmSync(bad.root, { recursive: true, force: true });
      fs.rmSync(weak.root, { recursive: true, force: true });
      fs.rmSync(epicBad.root, { recursive: true, force: true });
    }
  });

  it("fails plan validation when after: names an unknown or foreign-plan milestone and passes when all targets are local", async () => {
    const goalBad = setup({
      "intent.md": INTENT,
      "plan.md": [
        "## Architect register",
        "",
        "- epic `alpha` | architect `subarchitect` | plan `epics/alpha.md` | scope `src/alpha/**` | opened i1 | active",
        "",
        "## m1-shape — Shape",
        "",
        "- done: shaped",
        "- after: m9-typo, a-shape",
      ].join("\n"),
      "epics/alpha.md": "## a-shape — Epic shape\n\n- done: epic shaped\n",
      "delivery-status.md": "- Alpha — planned: `m1-shape`",
    });
    const goalClean = setup({
      "intent.md": INTENT,
      "plan.md": [
        "## m1-shape — Shape",
        "",
        "- done: shaped",
        "",
        "## m2-build — Build",
        "",
        "- done: built",
        "- after: m1-shape",
      ].join("\n"),
      "delivery-status.md": "- Alpha — planned: `m2-build`",
    });
    const epicBad = setup({
      "plan.md": [
        "## Architect register",
        "",
        "- epic `alpha` | architect `subarchitect` | plan `epics/alpha.md` | scope `src/alpha/**` | opened i1 | active",
        "",
        "## m1-shape — Goal only",
        "",
        "- done: goal",
      ].join("\n"),
      "delivery-status.md": "- Alpha — in alpha: planned",
      "epics/alpha.md": [
        "# Epic",
        "",
        "## a-shape — Shape",
        "",
        "- done: x",
        "- after: m1-shape",
      ].join("\n"),
      "epics/alpha/delivery-status.md": "- Alpha — planned: `a-shape`",
    });
    try {
      expect(
        await architectDeliveryFindings(goalBad.store, outcome("continue")),
      ).toEqual([
        'plan.md:8: milestone "m1-shape" `after:` names unknown milestone "m9-typo"',
        'plan.md:8: milestone "m1-shape" `after:` names unknown milestone "a-shape"',
      ]);
      expect(
        await architectDeliveryFindings(goalClean.store, outcome("continue")),
      ).toEqual([]);
      expect(
        await epicDeliveryFindings(epicBad.store, "alpha", outcome("continue")),
      ).toEqual([
        'epics/alpha.md:6: milestone "a-shape" `after:` names unknown milestone "m1-shape"',
      ]);
    } finally {
      fs.rmSync(goalBad.root, { recursive: true, force: true });
      fs.rmSync(goalClean.root, { recursive: true, force: true });
      fs.rmSync(epicBad.root, { recursive: true, force: true });
    }
  });
});
