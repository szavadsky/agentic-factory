import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfigs, packageRoot } from "../../src/kernel/config.js";
import { dryRunPrompts } from "../../src/kernel/prompt-dry-run.js";
import { validateCmd } from "../../src/kernel/prompts.js";

/** Every follow-up ask the dry-run must show, its template and a line it cannot omit. */
const FOLLOW_UP_ASKS = [
  {
    kind: "resume",
    template: "resume",
    carries: "- branch: `factory-task/dry-run`",
  },
  {
    kind: "reminder",
    template: "saga-reminder",
    carries: "This goal holds 24 tasks, past the configured 20.",
  },
  {
    kind: "repair",
    template: "delivery-repair",
    carries: "- sample outcome finding from the failed attempt",
  },
  {
    kind: "repair-unfinished",
    template: "unfinished-turn",
    carries: "- sample outcome finding from the failed attempt",
  },
  {
    kind: "last-call",
    template: "gate-last-call",
    carries: "This is the last call",
  },
  {
    kind: "rescue",
    template: "rescue-turn",
    carries: "- sample outcome finding from the failed attempt",
  },
] as const;

let root: string;
let renders: Map<string, string>;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "factory-follow-up-dry-run-"));
  renders = new Map(
    dryRunPrompts(loadConfigs(root), root).map((render) => [
      render.name,
      render.text,
    ]),
  );
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** Path-free text: the snapshot must not pin the checkout, runtime or temp root. */
function stableText(text: string): string {
  return text
    .split(validateCmd())
    .join("<validate_cmd>")
    .split(root)
    .join("<repo>")
    .split(packageRoot)
    .join("<factory>");
}

describe("follow-up asks in the dry-run", () => {
  for (const ask of FOLLOW_UP_ASKS) {
    it(`renders the ${ask.kind} ask`, () => {
      const text = renders.get(ask.template);
      expect(text, `the dry-run renders ${ask.template}`).toBeDefined();
      expect(text!).toContain(ask.carries);
      expect(text!).not.toContain("{{");
      expect(text!).not.toContain("{%");
      expect(stableText(text!)).toMatchSnapshot(ask.kind);
    });
  }
});
