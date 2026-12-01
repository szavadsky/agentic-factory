import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { loadConfigs } from "../src/kernel/config.js";
import { dryRunPrompts } from "../src/kernel/prompt-dry-run.js";
import { taskTypesVar } from "../src/kernel/prompt-schema.js";
import { makeTmp } from "./helpers/tmp.js";

const PROMPTS_DIR = path.join(import.meta.dir, "..", "prompts");

/** Names the kernel itself owns: a task kind, the steer route, the front class. */
const KERNEL_KINDS = ["development", "spike"];
const STEER_ROUTES = ["spike"];
const FRONT_CLASSES = ["trivial"];

describe("prompts: task type groups", () => {
  it("renders one block per group, in config order, in the architect, PM and plan-checker prompts", () => {
    const root = makeTmp("prompts-groups-");
    try {
      const configs = loadConfigs(root);
      const block = taskTypesVar(
        configs.process.taskTypes,
        configs.process.taskTypeGroups,
      );
      const groups = Object.keys(configs.process.taskTypeGroups ?? {});
      expect(groups).toEqual(["delivery", "knowledge", "barrier"]);
      const renders = new Map(
        dryRunPrompts(configs, root).map((r) => [r.name, r.text]),
      );
      for (const name of ["architect", "pm", "plan-checker"]) {
        const text = renders.get(name);
        expect(text, `no dry-run render for ${name}`).toBeDefined();
        expect(text).toContain(block);
        const heads = groups.map((group) =>
          text!.indexOf(`${group} — issue when:`),
        );
        expect(
          heads.every((at) => at >= 0),
          `${name} group lines`,
        ).toBe(true);
        expect(
          [...heads].sort((a, b) => a - b),
          `${name} order`,
        ).toEqual(heads);
      }
      const delivery = block.split("\n\n")[0]!;
      expect(delivery).toContain("- trivial (flow: just-implement");
      expect(delivery).not.toContain("- spike (");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps prompts free of configured type names beyond the kernel kind, steer route and front class", () => {
    const root = makeTmp("prompts-guard-");
    try {
      const allowed = new Set([
        ...KERNEL_KINDS,
        ...STEER_ROUTES,
        ...FRONT_CLASSES,
      ]);
      const names = Object.keys(loadConfigs(root).process.taskTypes).filter(
        (name) => !allowed.has(name),
      );
      expect(names.length).toBeGreaterThan(0);
      const offences: string[] = [];
      for (const file of fs.readdirSync(PROMPTS_DIR)) {
        // VARIABLES.md documents variables, not a prompt a model reads.
        if (!file.endsWith(".md") || file === "VARIABLES.md") continue;
        // `promote: true` is a flag key of any type, not the type's name.
        const text = fs
          .readFileSync(path.join(PROMPTS_DIR, file), "utf8")
          .replaceAll("promote: true", "");
        for (const name of names) {
          const escaped = name.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&");
          if (new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`).test(text)) {
            offences.push(`${file}: ${name}`);
          }
        }
      }
      expect(offences).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
