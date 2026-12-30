import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { fieldDescriptionsFromLibrary } from "../../src/kernel/field-descriptions.js";
import { promptContractProblems } from "../../src/kernel/prompt-contract.js";
import { loadPromptLibrary, loadPrompts } from "../../src/kernel/prompts.js";
import type { ProcessConfig, RunConfig } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { TEST_ARCHITECTURE, TEST_BOUNDARY } from "./helpers.js";

let root: string;

beforeEach(() => {
  root = makeTmp("factory-prompt-addendum-");
});

afterEach(() => {
  removeTreeSync(root);
});

function writeUnder(base: string, relative: string, text: string): void {
  const file = path.join(base, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

function library(overrideDirs: string[]): ReturnType<typeof loadPromptLibrary> {
  return loadPromptLibrary({
    builtinDir: path.join(root, "builtin"),
    overrideDirs,
  });
}

describe("prompt addenda", () => {
  it("appends an addendum at the end of the base template", () => {
    writeUnder(root, "builtin/include/rules/widget.md", "Base rules.\n");
    writeUnder(root, "repo/include/rules/widget.addendum.md", "Repo rules.\n");

    const lib = library([path.join(root, "repo")]);
    expect(lib.render("include/rules/widget", {})).toBe(
      "Base rules.\n\nRepo rules.\n",
    );
  });

  it("renders a field addendum without a prompt caller", () => {
    writeUnder(root, "builtin/include/fields/task/slug.md", "Base field.\n");
    writeUnder(
      root,
      "repo/include/fields/task/slug.addendum.md",
      "Field addendum.\n",
    );

    expect(
      fieldDescriptionsFromLibrary(library([path.join(root, "repo")])).render(
        "task",
        "slug",
      ),
    ).toBe("Base field.\n\nField addendum.\n");
  });

  it("inserts the addenda at the addendum marker", () => {
    writeUnder(
      root,
      "builtin/include/rules/widget.md",
      "Before\n{% addendum %}\nAfter\n",
    );
    writeUnder(root, "repo/include/rules/widget.addendum.md", "Inserted.");

    const lib = library([path.join(root, "repo")]);
    expect(lib.render("include/rules/widget", {})).toBe(
      "Before\nInserted.\nAfter\n",
    );
  });

  it("inserts an addendum carrying $ patterns verbatim at the marker", () => {
    writeUnder(
      root,
      "builtin/include/rules/widget.md",
      "Before\n{% addendum %}\nAfter\n",
    );
    const addendum = "run: IFS=$'\n' read; echo $$ and $&";
    writeUnder(root, "repo/include/rules/widget.addendum.md", addendum);

    const lib = library([path.join(root, "repo")]);
    expect(lib.render("include/rules/widget", {})).toBe(
      `Before\n${addendum}\nAfter\n`,
    );
  });

  it("stacks addenda across layers least specific first", () => {
    writeUnder(root, "builtin/include/rules/widget.md", "Base");
    writeUnder(root, "repo/include/rules/widget.addendum.md", "Repo addendum");
    writeUnder(root, "run/include/rules/widget.addendum.md", "Run addendum");

    const lib = library([path.join(root, "run"), path.join(root, "repo")]);
    expect(lib.render("include/rules/widget", {})).toBe(
      "Base\n\nRepo addendum\n\nRun addendum",
    );
  });

  it("stacks one addendum once when two layers resolve to the same dir", () => {
    writeUnder(root, "builtin/include/rules/widget.md", "Base line one.\n");
    writeUnder(
      root,
      "repo/include/rules/widget.addendum.md",
      "Repo addendum\n",
    );

    const repo = path.join(root, "repo");
    expect(library([repo, repo]).render("include/rules/widget", {})).toBe(
      "Base line one.\n\nRepo addendum\n",
    );
  });

  it("drops lower-layer addenda below a full replacement", () => {
    writeUnder(root, "builtin/include/rules/widget.md", "Base");
    writeUnder(
      root,
      "builtin/include/rules/widget.addendum.md",
      "Builtin addendum",
    );
    writeUnder(root, "repo/include/rules/widget.md", "Replacement");

    const lib = library([path.join(root, "repo")]);
    expect(lib.render("include/rules/widget", {})).toBe("Replacement");
  });

  it("keeps the preset calibration appending identically as a run addendum", () => {
    const process = {
      taskTypes: {},
      flows: {},
      boundary: TEST_BOUNDARY,
      architecture: TEST_ARCHITECTURE,
      reminders: 1,
      calibration: "DEFAULT",
      presets: { custom: { calibration: "CUSTOM" } },
    } as ProcessConfig;
    const run = { preset: "custom" } as RunConfig;
    const lib = loadPrompts(process, root, { run });
    expect(lib.render("include/rules/calibration", {})).toBe(
      "DEFAULT\n\nCUSTOM",
    );

    const emptyBase = loadPrompts({ ...process, calibration: "" }, root, {
      run,
    });
    expect(emptyBase.render("include/rules/calibration", {})).toBe("CUSTOM");
  });

  it("flags an addendum whose base exists in no layer", () => {
    writeUnder(root, "prompts/top/initial/role.md", "A role prompt.\n");
    writeUnder(
      root,
      "prompts/include/rules/ghost.addendum.md",
      "Nowhere to attach.\n",
    );

    expect(
      promptContractProblems(root).some(
        (p) =>
          p.includes("orphan addendum") &&
          p.includes("include/rules/ghost") &&
          p.includes("ghost.addendum.md"),
      ),
    ).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "rejects a flat overlay file and names its mirrored target",
    () => {
      writeUnder(root, "builtin/top/initial/implementer.md", "Shipped.\n");
      writeUnder(root, "repo/implementer.md", "Stale shadow.\n");

      expect(() => library([path.join(root, "repo")])).toThrow(
        /flat file ".*repo\/implementer\.md" is never read; move it to top\/initial\/implementer\.md/,
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects a flat orphan addendum in an overlay layer",
    () => {
      writeUnder(root, "builtin/top/initial/role.md", "Shipped.\n");
      writeUnder(root, "repo/ghost.addendum.md", "Nowhere to attach.\n");

      expect(() => library([path.join(root, "repo")])).toThrow(
        /orphan addendum ".*repo\/ghost\.addendum\.md" has no base template "ghost" in any layer/,
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects a mirrored orphan addendum in an overlay layer",
    () => {
      writeUnder(root, "builtin/top/initial/role.md", "Shipped.\n");
      writeUnder(
        root,
        "repo/include/rules/ghost.addendum.md",
        "Nowhere to attach.\n",
      );

      expect(() => library([path.join(root, "repo")])).toThrow(
        /orphan addendum ".*repo\/include\/rules\/ghost\.addendum\.md" has no base template "include\/rules\/ghost" in any layer/,
      );
    },
  );

  it("names the supplying base file and the addendum file in a parse error", () => {
    writeUnder(
      root,
      "builtin/include/rules/widget.md",
      "Before\n{% addendum %}\nAfter\n",
    );
    writeUnder(root, "repo/include/rules/widget.addendum.md", "{% if x %}\n");

    let message = "";
    try {
      library([path.join(root, "repo")]).render("include/rules/widget", {});
    } catch (error) {
      message = (error as Error).message;
    }
    const base = path.join(root, "builtin/include/rules/widget.md");
    expect(message).toContain(base);
    expect(message).toContain(
      path.join(root, "repo/include/rules/widget.addendum.md"),
    );
    expect(fs.existsSync(base)).toBe(true);
  });

  it("flags a base carrying more than one addendum marker", () => {
    writeUnder(
      root,
      "prompts/top/initial/role.md",
      "First {% addendum %} then {%- addendum -%} again.\n",
    );

    expect(
      promptContractProblems(root).some((p) =>
        p.includes("top/initial/role has 2 {% addendum %} markers"),
      ),
    ).toBe(true);
  });
});
