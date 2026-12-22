import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { loadPrompts } from "../../src/kernel/prompts.js";
import type { RunConfig } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { processConfig } from "./helpers.js";

/** A repo whose overlay supplies the only template the render reads. */
function libraryWithTemplate(template: string) {
  const repo = makeTmp("factory-prompt-defaults-");
  const dir = path.join(repo, ".factory", "prompts", "top", "initial");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "handoff.md"), template);
  return loadPrompts(processConfig(), repo, { run: {} as RunConfig });
}

describe("launch-wide prompt defaults", () => {
  it("defaults the checks handoff when a render has no checks record", () => {
    const lib = libraryWithTemplate(
      "{{checks_result}}|{{checks_tree}}|{{checks_log}}",
    );
    expect(lib.render("handoff", {})).toBe("no checks run|unknown|unknown");
  });

  it("renders a review with no base record as `not recorded`, never as green", () => {
    const lib = libraryWithTemplate("{{base_gates}}");
    const rendered = lib.render("handoff", {});
    expect(rendered).toStartWith("not recorded");
  });

  it("lets a turn's variable beat the default", () => {
    const lib = libraryWithTemplate("{{checks_result}}");
    expect(lib.render("handoff", { checks_result: "green" })).toBe("green");
  });
});
