import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import {
  architectDeliveryFindings,
  epicDeliveryFindings,
} from "../../src/kernel/delivery-status.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { Outcome } from "../../src/kernel/types.js";

const INTENT = "- [[Alpha]] a\n";

const PLAN = [
  "# Milestone 1",
  "",
  "## Architect register",
  "",
  "- epic `alpha` | architect `subarchitect` | plan `epics/alpha.md` | scope `src/alpha/**` | opened i1 | active",
  "",
  "## Milestone 1",
  "",
  "- goal-only — top work.",
].join("\n");

const outcome = (decision: Outcome["decision"]): Outcome => ({
  status: "done",
  summary: "s",
  concerns: [],
  forward: [],
  decision,
});

function setup(deliveryStatus: string) {
  const root = makeTmp("saga-delivery-move");
  const goalDir = path.join(root, "goal");
  fs.mkdirSync(goalDir, { recursive: true });
  fs.writeFileSync(path.join(goalDir, "intent.md"), INTENT);
  fs.writeFileSync(path.join(goalDir, "plan.md"), PLAN);
  fs.writeFileSync(path.join(goalDir, "delivery-status.md"), deliveryStatus);
  return { root, store: createFolderStore(goalDir, undefined, {}) };
}

/** Writes the epic's own file, or only its delivery status when text is given. */
function epicFile(root: string, name: string, text: string): void {
  const full = path.join(root, "goal", "epics", name);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}

function epicStatus(root: string, text: string): void {
  epicFile(root, "alpha/delivery-status.md", text);
}

describe("saga delivery move order", () => {
  it("lets a non-done goal turn move a slug before its epic writes the row", async () => {
    const missing = setup("- Alpha — in alpha: planned");
    const lacking = setup("- Alpha — in alpha: planned");
    try {
      for (const decision of ["continue", "blocked"] as const) {
        expect(
          await architectDeliveryFindings(missing.store, outcome(decision)),
        ).toEqual([]);
      }
      epicStatus(lacking.root, "# Delivery\n\nNo rows yet.\n");
      for (const decision of ["continue", "blocked"] as const) {
        expect(
          await architectDeliveryFindings(lacking.store, outcome(decision)),
        ).toEqual([]);
      }
    } finally {
      fs.rmSync(missing.root, { recursive: true, force: true });
      fs.rmSync(lacking.root, { recursive: true, force: true });
    }
  });

  it("rejects a moved row that carries full parts", async () => {
    const moved = "- Alpha — in alpha: planned · satisfied: x";
    const missing = setup(moved);
    const lacking = setup(moved);
    const expected = [
      'delivery-status.md:1: "Alpha" is in epic "alpha"; a moved slug keeps only the summary row',
    ];
    try {
      for (const decision of ["continue", "blocked"] as const) {
        expect(
          await architectDeliveryFindings(missing.store, outcome(decision)),
        ).toEqual(expected);
      }
      epicStatus(lacking.root, "# Delivery\n\nNo rows yet.\n");
      for (const decision of ["continue", "blocked"] as const) {
        expect(
          await architectDeliveryFindings(lacking.store, outcome(decision)),
        ).toEqual(expected);
      }
    } finally {
      fs.rmSync(missing.root, { recursive: true, force: true });
      fs.rmSync(lacking.root, { recursive: true, force: true });
    }
  });

  it("fails goal done while a moved slug lacks its epic row", async () => {
    const missing = setup("- Alpha — in alpha: satisfied");
    const lacking = setup("- Alpha — in alpha: satisfied");
    try {
      const expected = [
        'delivery-status.md:1: "Alpha" is in epic "alpha", whose epics/alpha/delivery-status.md has no row for it',
      ];
      expect(
        await architectDeliveryFindings(missing.store, outcome("done")),
      ).toEqual(expected);
      epicStatus(lacking.root, "# Delivery\n\nNo rows yet.\n");
      expect(
        await architectDeliveryFindings(lacking.store, outcome("done")),
      ).toEqual(expected);
      epicStatus(lacking.root, "- Alpha — satisfied: epic");
      expect(
        await architectDeliveryFindings(lacking.store, outcome("done")),
      ).toEqual([]);
    } finally {
      fs.rmSync(missing.root, { recursive: true, force: true });
      fs.rmSync(lacking.root, { recursive: true, force: true });
    }
  });

  it("rejects an epic consult until its file carries the moved row", async () => {
    const { root, store } = setup("- Alpha — in alpha: planned");
    try {
      epicFile(root, "alpha.md", "# Epic\n\n- a1 — epic work.");
      epicStatus(root, "# Delivery\n\nNo rows yet.\n");
      expect(
        await epicDeliveryFindings(store, "alpha", outcome("continue")),
      ).toEqual([
        'epics/alpha/delivery-status.md: no row for intent slug "Alpha"',
      ]);
      epicStatus(root, "- Alpha — satisfied: src/alpha");
      expect(
        await epicDeliveryFindings(store, "alpha", outcome("continue")),
      ).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
