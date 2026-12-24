import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import { gateTiersText } from "../../src/kernel/infra.js";
import {
  preflightFixture,
  preflightRefusal,
  promptFindings,
  writeOverlay,
} from "./preflight-helpers.js";

/** A role prompt's asks and a kernel message template, as overlay paths. */
const TEMPLATES = [
  "prompts/top/initial/implementer.md",
  "prompts/top/resumed/implementer.md",
  "prompts/top/resumed-denovo/implementer.md",
  "prompts/top/messages/resume.md",
];

async function overlaid(overlays: Record<string, string>) {
  const f = await preflightFixture();
  const files = Object.entries(overlays).map(([relative, text]) =>
    writeOverlay(f.repo.dir, relative, text),
  );
  f.repo.commit("prompt overlays");
  return { f, files };
}

/** Every template breaks in one launch, so each must be judged on its own. */
const everywhere = (text: string) =>
  Object.fromEntries(TEMPLATES.map((template) => [template, text]));

const required = (file: string | undefined, needle: string) =>
  expect.objectContaining({
    file,
    key: "required-prompt",
    message: expect.stringContaining(needle),
  });

const hidden = (text: string) => `{% if false %}${text}{% endif %}\n`;

describe("required prompts no value can render", () => {
  it.each([
    ["a syntax error", hidden("{% nope %}"), "nope"],
    ["a missing include", hidden("{% include 'rules/absent-x' %}"), "absent-x"],
    [
      "a missing include in a liquid tag",
      "{% liquid\n  comment\n    comment\n    endcomment\n  endcomment\n  raw\n  endraw\n  include 'rules/absent-y'\n%}\n",
      "absent-y",
    ],
    ["an unknown name", hidden("{{ no_such_variable }}"), "no_such_variable"],
    [
      "an unknown name in an include name",
      hidden('{% include "rules/{{ no_such_name | upcase }}" %}'),
      "no_such_name",
    ],
  ])("refuses %s behind a condition, naming it", async (_l, text, needle) => {
    const { f, files } = await overlaid(everywhere(text));
    const err = await preflightRefusal(f.input);
    for (const file of files) {
      expect(err.findings).toContainEqual(required(file, needle));
    }
    expect(err.findings.filter((finding) => finding.scope)).toEqual([]);
  });

  it.each(
    [
      ["the included file", "prompts/include/rules/part.md"],
      [
        "the included file's addendum",
        "prompts/include/rules/part.addendum.md",
      ],
    ].flatMap(([where, holder]) =>
      [
        ["a syntax error", "{% nope %}", "nope"],
        ["a missing include", "{% include 'rules/absent-x' %}", "absent-x"],
        ["an unknown name", "{{ no_such_variable }}", "no_such_variable"],
      ].map(([what, text, needle]) => [what, where, holder, text, needle]),
    ),
  )("names %s in %s, not the top", async (_w, _l, holder, text, needle) => {
    const { f, files } = await overlaid({
      "prompts/include/rules/part.md": "A part.\n",
      [holder!]: hidden(text!),
      "prompts/top/initial/implementer.md": "{% include 'rules/part' %}\n",
    });
    const file = files.find((entry) =>
      entry.split("\\").join("/").endsWith(holder!),
    );
    const err = await preflightRefusal(f.input);
    expect(err.findings).toContainEqual(required(file, needle!));
    expect(new Set(err.findings.map((finding) => finding.file))).toEqual(
      new Set([file!]),
    );
  });

  // Root reads any file, and Windows ignores the mode bits.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "names an unreadable included file, not the top",
    async () => {
      const { f, files } = await overlaid({
        "prompts/include/rules/part.md": "A part.\n",
        "prompts/top/initial/implementer.md": hidden(
          "{% include 'rules/part' %}",
        ),
      });
      const file = files[0]!;
      try {
        fs.chmodSync(file, 0o000);
        const err = await preflightRefusal(f.input);
        expect(err.findings).toContainEqual(required(file, "EACCES"));
      } finally {
        fs.chmodSync(file, 0o644);
        f.repo.cleanup();
      }
    },
  );

  it("accepts guarded, defaulted and declared names the registry lacks", async () => {
    const { f } = await overlaid(
      everywhere(
        [
          "{% if defined(no_such_a) %}{{ no_such_a }}{% endif %}",
          '{{ no_such_b | default: "x" }} {{ OWN }}',
          "{%- comment -%}definitions{%- endcomment -%}",
          '- `OWN` = `{{ no_such_c | default: "y" }}`',
          "{%- comment -%}enddefinitions{%- endcomment -%}",
          "",
        ].join("\n"),
      ),
    );
    expect(
      (await promptFindings(f.input)).filter(
        (finding) => finding.key === "required-prompt",
      ),
    ).toEqual([]);
  });
});

describe("required prompts failing on a value", () => {
  it.each([
    ["a computed include", '{% include "picked/{{ role }}" %}\n', "picked/"],
    [
      "a computed include over a library default",
      '{% include "picked/{{ env }}" %}\n',
      "picked/",
    ],
    ["a property", "{{ worktree.name }}\n", "worktree.name"],
    ["a configured property", "{{ project_type.name }}\n", "name"],
    [
      "a configured computed include",
      '{% include "picked/{{ depth }}" %}\n',
      "picked/2",
    ],
  ])("only warns on %s in every template", async (_l, text, needle) => {
    const { f, files } = await overlaid({
      ...everywhere(text),
      "prompts/include/picked/other.md": "Other.\n",
    });
    const warnings = await promptFindings(f.input);
    for (const file of files.slice(0, TEMPLATES.length)) {
      expect(warnings).toContainEqual(
        expect.objectContaining({
          file,
          key: "required-prompt",
          scope: "prompt-contract",
          message: expect.stringContaining(needle),
        }),
      );
    }
  });

  // gateTiersText() contains "|" which Windows filenames reject.
  it.skipIf(process.platform === "win32")(
    "only warns on a broken computed target in every template",
    async () => {
      const { f, files } = await overlaid({
        ...everywhere('{% include "picked/{{ gate_tiers }}" %}\n'),
        [`prompts/include/picked/${gateTiersText()}.md`]: "{% nope %}\n",
      });
      const warnings = await promptFindings(f.input);
      for (const file of files.slice(0, TEMPLATES.length)) {
        expect(warnings).toContainEqual(
          expect.objectContaining({
            file,
            key: "required-prompt",
            scope: "prompt-contract",
            message: expect.stringContaining("nope"),
          }),
        );
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "says nothing when the configured values select sound targets",
    async () => {
      const { f } = await overlaid({
        ...everywhere(
          '{% include "picked/{{ depth }}" %}{% include "picked/{{ gate_tiers }}" %}\n',
        ),
        "prompts/include/picked/2.md": "Depth.\n",
        [`prompts/include/picked/${gateTiersText()}.md`]: "Tiers.\n",
      });
      expect(
        (await promptFindings(f.input)).filter(
          (finding) => finding.key === "required-prompt",
        ),
      ).toEqual([]);
    },
  );
});
