import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { loadPromptLibrary, loadPrompts } from "../src/kernel/prompts.js";
import type { ProcessConfig, RunConfig } from "../src/kernel/types.js";
import { disposeTree, makeTmp, writeTmpFile } from "./helpers/tmp.js";
import { TEST_BOUNDARY } from "./kernel/helpers.js";
import { defs } from "./kernel/prompt-contract-helpers.js";

let dir: string;

describe("prompts: PromptLibrary", () => {
  beforeEach(() => {
    dir = makeTmp("prompts-test-");
    fs.mkdirSync(path.join(dir, "include", "_shared"), { recursive: true });
    fs.mkdirSync(path.join(dir, "steps"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "include", "_shared", "containment.md"),
      "Workspace Containment: stay inside the worktree.",
    );
    fs.writeFileSync(
      path.join(dir, "steps", "develop.md"),
      "# Develop\nTask: {{task}}\n{% include '_shared/containment' %}\n",
    );
  });

  afterEach(() => {
    disposeTree(dir);
  });

  it("renders includes and leaves no unresolved variables", () => {
    const lib = loadPromptLibrary({ builtinDir: dir });
    expect(lib.render("steps/develop", { task: "add auth" })).toContain(
      "Task: add auth",
    );
    expect(lib.render("steps/develop", { task: "add auth" })).toContain(
      "Workspace Containment",
    );
  });

  it("throws for a missing variable and reports placeholders", () => {
    const lib = loadPromptLibrary({ builtinDir: dir });
    expect(lib.placeholders("steps/develop")).toEqual(["task"]);
    expect(() => lib.render("steps/develop", {})).toThrow(
      "Missing required prompt variables",
    );
    expect(() => lib.render("steps/missing", {})).toThrow("not found");
  });

  it("renders a guarded include in its chain context and keeps the declared default", () => {
    const prompts = path.join(dir, "prompts");
    fs.mkdirSync(path.join(prompts, "include", "rules"), { recursive: true });
    fs.mkdirSync(path.join(prompts, "top", "initial"), { recursive: true });
    fs.writeFileSync(
      path.join(prompts, "include", "rules", "shared.md"),
      "{% if defined(X) %}value {{ X }}{% else %}absent{% endif %}\n",
    );
    fs.writeFileSync(
      path.join(prompts, "top", "initial", "alpha.md"),
      '{% include "rules/shared" %}\n{%- comment -%}definitions{%- endcomment -%}\n- `TASKFILE` = `{{ task_path }}`\n- `X` = `one`\n{%- comment -%}enddefinitions{%- endcomment -%}\n',
    );
    fs.writeFileSync(
      path.join(prompts, "top", "initial", "beta.md"),
      '{% include "rules/shared" %}\n{%- comment -%}definitions{%- endcomment -%}\n- `TASKFILE` = `{{ task_path }}`\n{%- comment -%}enddefinitions{%- endcomment -%}\n',
    );
    const lib = loadPromptLibrary({ builtinDir: prompts });
    expect(lib.placeholders("top/initial/alpha", {})).not.toContain("X");
    expect(lib.placeholders("top/initial/beta", {})).not.toContain("X");
    expect(lib.render("top/initial/alpha", { task_path: "/t.md" })).toContain(
      "value one",
    );
    expect(lib.render("top/initial/beta", { task_path: "/t.md" })).toContain(
      "absent",
    );
  });

  it("leaves defined() and include tags inside raw blocks literal on render", () => {
    const lib = loadPromptLibrary({
      builtinDir: dir,
      overrides: {
        sample:
          "Prose defined(X) stays. {% comment %}MUST defined(X){% endcomment %}{% raw %}defined(X) {% include 'rules/missing' %}{% endraw %}",
      },
    });
    expect(lib.placeholders("sample")).toEqual([]);
    expect(lib.render("sample", {})).toBe(
      "Prose defined(X) stays. defined(X) {% include 'rules/missing' %}",
    );
  });

  it("resolves a computed include from a known variable and skips an empty one", () => {
    const lib = loadPromptLibrary({
      builtinDir: dir,
      overrides: {
        reviewer: '{% include "author/{{ author }}/body" %}',
        "include/author/implementer/body": "{{ body_var }}",
        architect:
          '{% if project_type != "" %}{% include "project-type/{{ project_type }}" %}{% endif %}',
      },
    });
    expect(lib.placeholders("reviewer")).toEqual(["author"]);
    expect(lib.placeholders("reviewer", { author: "implementer" })).toEqual([
      "author",
      "body_var",
    ]);
    expect(lib.placeholders("architect", { project_type: "" })).toEqual([
      "project_type",
    ]);
    expect(() =>
      lib.placeholders("architect", { project_type: "software" }),
    ).toThrow('Prompt fragment "include/project-type/software" not found');
  });

  it("lets the process config replace the calibration partial", () => {
    const process = {
      flows: {},
      boundary: TEST_BOUNDARY,
      reminders: 1,
      calibration: "CUSTOM CALIBRATION",
    } as ProcessConfig;
    const lib = loadPrompts(process, dir, { run: {} as RunConfig });
    expect(lib.render("include/rules/calibration", {})).toBe(
      "CUSTOM CALIBRATION",
    );
    // Built-ins still render when the process config sets no calibration.
    const builtin = loadPrompts(
      { flows: {}, boundary: TEST_BOUNDARY, reminders: 1 } as ProcessConfig,
      dir,
      { run: {} as RunConfig },
    );
    const builtinRender = builtin.render("include/rules/calibration", {});
    expect(builtinRender).not.toBe("CUSTOM CALIBRATION");
    expect(builtinRender.trim()).not.toBe("");
  });

  it("lets an override directory shadow the built-in fragment", () => {
    const overrideDir = makeTmp("prompts-override-");
    try {
      fs.mkdirSync(path.join(overrideDir, "steps"), { recursive: true });
      fs.writeFileSync(
        path.join(overrideDir, "steps", "develop.md"),
        "override {{task}}",
      );
      const lib = loadPromptLibrary({
        builtinDir: dir,
        overrideDirs: [overrideDir],
      });
      expect(lib.render("steps/develop", { task: "x" })).toBe("override x");
    } finally {
      disposeTree(overrideDir);
    }
  });

  it("child scopes shadow the parent without mutating it", () => {
    const lib = loadPromptLibrary({
      builtinDir: dir,
      defaults: { task: "parent" },
    });
    const child = lib.child({ task: "child" });
    expect(child.render("steps/develop")).toContain("Task: child");
    expect(lib.render("steps/develop")).toContain("Task: parent");
    expect(child.render("steps/develop", { task: "render" })).toContain(
      "Task: render",
    );
    expect(child.defaults.task).toBe("parent");
  });

  it("unreferenced getters do not run and referenced getters run once", () => {
    let usedCalls = 0;
    let unusedCalls = 0;
    const layer: Record<string, unknown> = {};
    Object.defineProperty(layer, "used", {
      enumerable: true,
      configurable: true,
      get(): string {
        usedCalls += 1;
        return "U";
      },
    });
    Object.defineProperty(layer, "unused", {
      enumerable: true,
      configurable: true,
      get(): string {
        unusedCalls += 1;
        return "X";
      },
    });
    const lib = loadPromptLibrary({
      builtinDir: dir,
      overrides: { plain: "{{used}} {{used}}", other: "{{unused}}" },
    }).child(layer);
    expect(lib.render("plain")).toBe("U U");
    expect(usedCalls).toBe(1);
    expect(unusedCalls).toBe(0);
    expect(lib.render("other")).toBe("X");
    expect(unusedCalls).toBe(1);
  });

  it("an absent env key in an if renders without throwing", () => {
    const overrides = {
      envtest: "{% if env.FACTORY_PROMPT_MISSING %}YES{% else %}NO{% endif %}",
    };
    expect(
      loadPromptLibrary({ builtinDir: dir, overrides, env: {} }).render(
        "envtest",
      ),
    ).toBe("NO");
    expect(
      loadPromptLibrary({ builtinDir: dir, overrides }).render("envtest"),
    ).toBe("NO");
    expect(
      loadPromptLibrary({
        builtinDir: dir,
        overrides,
        env: { FACTORY_PROMPT_MISSING: "1" },
      }).render("envtest"),
    ).toBe("YES");
  });
  it("snapshots bundled prompts once while overlays remain live", () => {
    const overlay = makeTmp("prompts-overlay-live-");
    try {
      fs.mkdirSync(path.join(overlay, "steps"), { recursive: true });
      fs.writeFileSync(
        path.join(overlay, "steps", "develop.md"),
        "overlay one {{task}}",
      );
      const lib = loadPromptLibrary({
        builtinDir: dir,
        overrideDirs: [overlay],
        snapshotBuiltin: true,
      });
      const originalContainment = lib.render("include/_shared/containment", {});
      fs.writeFileSync(
        path.join(dir, "include", "_shared", "containment.md"),
        "Changed containment.",
      );
      fs.writeFileSync(
        path.join(overlay, "steps", "develop.md"),
        "overlay two {{task}}",
      );
      expect(lib.render("include/_shared/containment", {})).toBe(
        originalContainment,
      );
      expect(lib.render("steps/develop", { task: "A" })).toBe("overlay two A");
      fs.writeFileSync(path.join(dir, "steps", "added.md"), "added later");
      expect(() => lib.render("steps/added", {})).toThrow("not found");
    } finally {
      disposeTree(overlay);
    }
  });
  it("validates a frozen snapshot layout from captured files", () => {
    const bad = makeTmp("prompts-frozen-bad-");
    try {
      fs.mkdirSync(path.join(bad, "include"), { recursive: true });
      fs.writeFileSync(path.join(bad, "include", "base.md"), "base");
      fs.writeFileSync(path.join(bad, "flat.md"), "flat");
      expect(() =>
        loadPromptLibrary({ builtinDir: bad, snapshotBuiltin: true }),
      ).toThrow("prompt layout: flat file");
    } finally {
      disposeTree(bad);
    }
  });

  it("keeps Windows case-insensitive bundled lookup in a snapshot", () => {
    if (process.platform !== "win32") return;
    const lib = loadPromptLibrary({ builtinDir: dir, snapshotBuiltin: true });
    expect(lib.render("Steps/Develop", { task: "case" })).toContain(
      "Task: case",
    );
  });
  it("captures case-insensitive Markdown extensions on Windows", () => {
    if (process.platform !== "win32") return;
    const upper = makeTmp("prompts-upper-ext-");
    try {
      fs.mkdirSync(path.join(upper, "include"), { recursive: true });
      fs.writeFileSync(path.join(upper, "include", "part.MD"), "upper text");
      const lib = loadPromptLibrary({
        builtinDir: upper,
        snapshotBuiltin: true,
      });
      expect(lib.render("include/part", {})).toBe("upper text");
    } finally {
      disposeTree(upper);
    }
  });
});

describe("prompts: definitions block includes", () => {
  let root: string;

  beforeEach(() => {
    root = makeTmp("prompts-defs-");
  });

  afterEach(() => {
    disposeTree(root);
  });

  it("keeps a guarded/defaulted rule included from a definitions block optional", () => {
    const prompts = path.join(root, "prompts");
    writeTmpFile(
      prompts,
      "top/initial/alpha.md",
      `Do TASKFILE.\n${defs("- `X` = {% include 'rules/guarded' %}")}`,
    );
    writeTmpFile(
      prompts,
      "include/rules/guarded.md",
      '{% if defined(OPT_VAR) %}{{ OPT_VAR }}{% endif %}{{ DEF_VAR | default: "x" }}{{ NEEDED_VAR }}',
    );
    const library = loadPromptLibrary({ builtinDir: prompts });
    const placeholders = library.placeholders("alpha");
    expect(placeholders).toContain("NEEDED_VAR");
    expect(placeholders).not.toContain("OPT_VAR");
    expect(placeholders).not.toContain("DEF_VAR");
    expect(() =>
      library.render("alpha", { task_path: "/t", NEEDED_VAR: "v" }),
    ).not.toThrow();
    expect(() => library.render("alpha", { task_path: "/t" })).toThrow(
      "Missing required prompt variables",
    );
  });

  it("follows a computed include from a definitions block", () => {
    const prompts = path.join(root, "prompts");
    writeTmpFile(
      prompts,
      "top/initial/alpha.md",
      `Do TASKFILE.\n${defs('- `X` = {% include "pieces/{{ key }}" %}')}`,
    );
    writeTmpFile(
      prompts,
      "include/pieces/a.md",
      "{% if defined(OPT_PIECE) %}{{ OPT_PIECE }}{% endif %}{{ NEEDED_VAR }}",
    );
    const library = loadPromptLibrary({ builtinDir: prompts });
    const withKey = library.placeholders("alpha", { key: "a" });
    expect(withKey).toContain("key");
    expect(withKey).toContain("NEEDED_VAR");
    expect(withKey).not.toContain("OPT_PIECE");
    const withoutKey = library.placeholders("alpha");
    expect(withoutKey).toContain("key");
    expect(withoutKey).not.toContain("NEEDED_VAR");
    expect(() => library.placeholders("alpha", { key: "b" })).toThrow(
      'Prompt fragment "include/pieces/b" not found',
    );
  });

  it("analyses a computed definitions include per layer stack", () => {
    const note = `Note.\n${defs('- `X` = {% include "pieces/{{ key }}" %}')}`;
    writeTmpFile(root, "stack-a/prompts/top/messages/note.md", note);
    writeTmpFile(root, "stack-b/prompts/top/messages/note.md", note);
    writeTmpFile(root, "stack-a/prompts/include/pieces/a.md", "{{ AAA_ONLY }}");
    writeTmpFile(root, "stack-b/prompts/include/pieces/a.md", "{{ BBB_ONLY }}");
    const firstLibrary = loadPromptLibrary({
      builtinDir: path.join(root, "stack-a/prompts"),
    });
    const first = firstLibrary.placeholders("note", { key: "a" });
    expect(first).toContain("AAA_ONLY");
    expect(first).not.toContain("BBB_ONLY");
    const library = loadPromptLibrary({
      builtinDir: path.join(root, "stack-b/prompts"),
    });
    const second = library.placeholders("note", { key: "a" });
    expect(second).toContain("BBB_ONLY");
    expect(second).not.toContain("AAA_ONLY");
  });

  it("fails when a rule included from a definitions block has a syntax error", () => {
    const prompts = path.join(root, "prompts");
    writeTmpFile(
      prompts,
      "top/initial/alpha.md",
      `Do TASKFILE.\n${defs("- `X` = {% include 'rules/broken' %}")}`,
    );
    writeTmpFile(
      prompts,
      "include/rules/broken.md",
      "Broken {% if x %} rule.\n",
    );
    const library = loadPromptLibrary({ builtinDir: prompts });
    expect(() => library.placeholders("alpha")).toThrow("not closed");
    expect(() => library.render("alpha", { task_path: "/t" })).toThrow(
      "not closed",
    );
  });

  it("fails when the definitions block itself has a syntax error", () => {
    const prompts = path.join(root, "prompts");
    writeTmpFile(
      prompts,
      "top/initial/alpha.md",
      `Do TASKFILE.\n${defs("- `X` = {% if x %}")}`,
    );
    const library = loadPromptLibrary({ builtinDir: prompts });
    expect(() => library.placeholders("alpha")).toThrow("not closed");
  });
});
