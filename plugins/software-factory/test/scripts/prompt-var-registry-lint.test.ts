import { describe, expect, it, setDefaultTimeout } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  promptVarRegistryProblems,
  registryProblems,
  usedPromptVariables,
} from "../../scripts/prompt-var-registry-lint.js";
import { makeTmp } from "../helpers/tmp.js";

const TEST_TIMEOUT_MS = 300_000;
if (process.platform === "win32") setDefaultTimeout(TEST_TIMEOUT_MS);

function rootWithPrompts(files: Record<string, string>): string {
  const root = makeTmp("factory-registry-lint-");
  fs.mkdirSync(path.join(root, "src", "kernel"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "src", "kernel", "prompt-var-registry.ts"),
    "",
  );
  fs.mkdirSync(path.join(root, "prompts"), { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(root, "prompts", name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  return root;
}

const PREFIX = "prompt var registry lint:";

describe("promptVarRegistryProblems", () => {
  it("is silent on a tree without prompts", () => {
    expect(promptVarRegistryProblems(makeTmp("factory-no-prompts-"))).toEqual(
      [],
    );
  });

  it("is silent on a fixture tree whose prompts carry no registry", () => {
    const root = makeTmp("factory-fixture-tree-");
    fs.mkdirSync(path.join(root, "prompts"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "prompts", "custom.md"),
      "{{ anything }}\n",
      "utf8",
    );
    expect(promptVarRegistryProblems(root)).toEqual([]);
  });

  it("flags a placeholder the registry does not define", () => {
    const root = rootWithPrompts({
      "top/initial/custom.md": "{{ intent_path }} {{ bogus_var }}\n",
    });
    const problems = promptVarRegistryProblems(root);
    expect(problems).toContain(
      `${PREFIX} "bogus_var" is referenced by a template fragment but is not in the registry`,
    );
    expect(problems).not.toContain(
      `${PREFIX} "intent_path" is referenced by a template fragment but is not in the registry`,
    );
  });

  it("flags dead variable references in both turn-map layers", () => {
    const root = rootWithPrompts({
      "top/messages/turn-map-instruction.md":
        "{%- comment -%}scope: turn{%- endcomment -%}\n{{context_map_path}} {{instruction_typo}}\n",
      "top/messages/turn-map.md":
        "{%- comment -%}scope: turn{%- endcomment -%}\n{{context_map_sections}} {{map_typo}}\n",
    });
    const problems = promptVarRegistryProblems(root);
    expect(problems).toContain(
      `${PREFIX} "instruction_typo" is referenced by a template fragment but is not in the registry`,
    );
    expect(problems).toContain(
      `${PREFIX} "map_typo" is referenced by a template fragment but is not in the registry`,
    );
  });

  it("skips fragments whose transitive includes name a dead partial", () => {
    const root = rootWithPrompts({
      "top/initial/role.md": "{% include 'part' %} {{ role_var }}\n",
      "include/part.md": "{% include 'missing' %}\n",
      "top/initial/valid.md": "{{ intent_path }}\n",
    });
    const used = usedPromptVariables(path.join(root, "prompts"));
    expect(used.has("intent_path")).toBe(true);
    expect(used.has("role_var")).toBe(false);
    expect(() => promptVarRegistryProblems(root)).not.toThrow();
  });

  it("flags a registry entry no template references", () => {
    const root = rootWithPrompts({
      "top/initial/custom.md": "{{ intent_path }}\n",
    });
    expect(promptVarRegistryProblems(root)).toContain(
      `${PREFIX} variable "steers" is registered but no template fragment references it`,
    );
  });

  it("flags a turn variable under a goal scope and allows it under turn", () => {
    const goalRoot = rootWithPrompts({
      "top/initial/entry.md":
        "{%- comment -%}scope: goal{%- endcomment -%}\n{{ summary }}\n",
    });
    expect(
      promptVarRegistryProblems(goalRoot).filter((problem) =>
        problem.includes("declares scope"),
      ),
    ).toEqual([
      `${PREFIX} entry template "top/initial/entry" declares scope "goal" but uses variable "summary" from deeper scope "turn"`,
    ]);

    const turnRoot = rootWithPrompts({
      "top/initial/entry.md":
        "{%- comment -%}scope: turn{%- endcomment -%}\n{{ summary }}\n",
    });
    expect(
      promptVarRegistryProblems(turnRoot).filter((problem) =>
        problem.includes("declares scope"),
      ),
    ).toEqual([]);
  });

  it(
    "is silent on this package's own tree",
    () => {
      const root = path.resolve(import.meta.dir, "../..");
      expect(promptVarRegistryProblems(root)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("registryProblems", () => {
  it("flags a duplicated name and an empty meaning", () => {
    const problems = registryProblems([
      { name: "intent_path", level: "goal", meaning: "Intent.", sample: "" },
      { name: "intent_path", level: "goal", meaning: "Again.", sample: "" },
      { name: "plan_path", level: "goal", meaning: " ", sample: "" },
      { name: "pack_path", level: "goal", meaning: "Pack.", sample: "" },
    ]);
    expect(problems).toEqual([
      `${PREFIX} variable "plan_path" has an empty meaning`,
      `${PREFIX} variable "intent_path" is registered twice`,
    ]);
  });
});

describe("usedPromptVariables", () => {
  it("follows a computed include to the fragment it can name", () => {
    const root = rootWithPrompts({
      "top/initial/reviewer.md": '{% include "author/{{ author }}/body" %}\n',
      "include/author/implementer/body.md": "{{ body_var }}\n",
      "include/author/architect/body.md": "{{ plan_var }}\n",
    });
    const used = usedPromptVariables(path.join(root, "prompts"));
    expect(used.has("author")).toBe(true);
    expect(used.has("body_var")).toBe(true);
    expect(used.has("plan_var")).toBe(true);
  });
});
