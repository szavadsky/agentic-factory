import { describe, expect, it } from "bun:test";
import fs from "node:fs";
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

/** Failures a real value may not have, with the variable each depends on. */
const SAMPLE_FAILURES = [
  ["a computed include", '{% include "rules/{{ role }}" %}\n', "role"],
  ["a property", "Work in {{ worktree.name }}.\n", "worktree.name"],
  ["a dynamic include", "{% include worktree %}\n", "worktree"],
  [
    "a filtered computed include",
    '{% include "rules/{{ role | upcase }}" %}\n',
    "role",
  ],
  [
    "a two-variable include",
    '{% include "rules/{{ role }}/x/{{ worktree }}" %}\n',
    "role, worktree",
  ],
] as const;

const CERTAIN_FAILURES = [
  ["a syntax error", "{% if broken %}\n", "if broken"],
  ["a missing include", "{% include 'rules/absent-x' %}\n", "rules/absent-x"],
  [
    "a missing include in a liquid tag",
    "{{ role }}\n{% liquid\n  comment\n    comment\n    endcomment\n  endcomment\n  raw\n  endraw\n  include 'rules/absent-y'\n%}\n",
    "rules/absent-y",
  ],
  ["an unknown name", "Do {{ no_such_variable }}.\n", "no_such_variable"],
  ["a constant include", "{% include 5 %}\n", "include 5"],
  [
    "a filtered include no value can satisfy",
    '{% include "no-dir/{{ role | upcase }}" %}\n',
    "no-dir/",
  ],
  ["a constant computed include", '{% include "rules/{{ 5 }}" %}\n', "rules/5"],
  [
    "an unknown name in an include",
    '{% include "rules/{{ no_such_name | upcase }}" %}\n',
    "no_such_name",
  ],
] as const;

async function overlaid(overlays: Record<string, string>) {
  const f = await preflightFixture();
  const files = Object.entries(overlays).map(([relative, text]) =>
    writeOverlay(f.repo.dir, relative, text),
  );
  f.repo.commit("prompt overlays");
  return { f, files };
}

const required = (file: string | undefined, needle: string) =>
  expect.objectContaining({
    file,
    key: "required-prompt",
    message: expect.stringContaining(needle),
  });

describe("required prompts failing only on a sample value", () => {
  // Every template breaks in one launch, so each must be judged on its own.
  const everywhere = (text: string) =>
    overlaid(Object.fromEntries(TEMPLATES.map((template) => [template, text])));

  it.each(SAMPLE_FAILURES)(
    "launches with a warning on %s, naming each file and the variable",
    async (_label, text, variable) => {
      const { f, files } = await everywhere(text);
      const warnings = (await promptFindings(f.input)).filter(
        (finding) => finding.key === "required-prompt",
      );
      for (const file of files.slice(1)) {
        expect(warnings).toContainEqual(
          required(file, `sample value of ${variable}:`),
        );
      }
      expect(new Set(warnings.map((finding) => finding.file))).toEqual(
        new Set(files),
      );
    },
  );

  it.each(CERTAIN_FAILURES)(
    "refuses %s, naming each file",
    async (_label, text, needle) => {
      const { f, files } = await everywhere(text);
      const err = await preflightRefusal(f.input);
      for (const file of files) {
        expect(err.findings).toContainEqual(required(file, needle));
      }
    },
  );

  /** Findings other than the definitions block these bare overlays lack. */
  const unexpected = async (input: Parameters<typeof promptFindings>[0]) =>
    (await promptFindings(input)).filter(
      (finding) => !finding.message.includes("final definitions block"),
    );

  it.each([
    ["a liquid tag comment", 'comment\n  include "nope"\n  endcomment'],
    [
      "a nested liquid tag comment",
      "comment\n  comment\n  endcomment\n  include 5\n  endcomment",
    ],
    ["a liquid tag raw block", 'raw\n  include "nope"\n  endraw'],
    ["a liquid tag line comment", '# include "nope"'],
  ])("launches without a finding on an include in %s", async (_label, body) => {
    const { f } = await everywhere(`{% liquid\n  ${body}\n  echo "ok"\n%}\n`);
    expect(await unexpected(f.input)).toEqual([]);
  });

  it("launches without a finding on an include in a nested comment", async () => {
    const { f } = await everywhere(
      '{% comment %}{% comment %}{% endcomment %}{% include "nope" %}{% endcomment %}\n',
    );
    expect(await unexpected(f.input)).toEqual([]);
  });

  // Root reads any file, and Windows ignores the mode bits.
  const canDropRead = process.platform !== "win32" && process.getuid?.() !== 0;

  it.skipIf(!canDropRead)(
    "refuses unreadable templates, naming each",
    async () => {
      const { f, files } = await everywhere("Readable.\n");
      try {
        for (const file of files) fs.chmodSync(file, 0o000);
        const err = await preflightRefusal(f.input);
        for (const file of files) {
          expect(err.findings).toContainEqual(required(file, "EACCES"));
        }
      } finally {
        for (const file of files) fs.chmodSync(file, 0o644);
      }
    },
  );

  it.each([
    ["a syntax error", "{% if %}\n", "invalid value expression"],
    ["an unknown name", "{{ no_such_variable }}\n", "no_such_variable"],
  ])(
    "names the computed include target with %s and the variable selecting it",
    async (_label, text, needle) => {
      const { f, files } = await overlaid({
        "prompts/include/picked/implementer.md": text,
        "prompts/top/initial/implementer.md":
          '{% include "picked/{{ role }}" %}\n',
      });
      expect(await promptFindings(f.input)).toContainEqual(
        expect.objectContaining({
          file: files[0],
          scope: "prompt-contract",
          message: expect.stringMatching(
            new RegExp(`sample value of role: .*${needle}`),
          ),
        }),
      );
    },
  );

  it.skipIf(!canDropRead)(
    "warns on an unreadable computed include target, naming it and the variable",
    async () => {
      const { f, files } = await overlaid({
        "prompts/include/picked/implementer.md": "Readable.\n",
        "prompts/top/initial/implementer.md":
          '{% include "picked/{{ role }}" %}\n',
      });
      const file = files[0]!;
      try {
        fs.chmodSync(file, 0o000);
        expect(await promptFindings(f.input)).toContainEqual(
          expect.objectContaining({
            file,
            key: "required-prompt",
            scope: "prompt-contract",
            message: expect.stringContaining("sample value of role:"),
          }),
        );
      } finally {
        fs.chmodSync(file, 0o644);
      }
    },
  );
  it("names the addendum holding a computed include the sample value fails", async () => {
    const { f, files } = await overlaid({
      "prompts/top/initial/implementer.addendum.md":
        '{% include "rules/{{ role }}" %}\n',
    });
    expect(await promptFindings(f.input)).toContainEqual(
      expect.objectContaining({
        file: files[0],
        key: "required-prompt",
        scope: "prompt-contract",
        message: expect.stringContaining("sample value of role:"),
      }),
    );
  });

  it.each([
    ["a property", "{{ worktree.name }}\n", "worktree.name"],
    ["a dynamic include", "{% include worktree %}\n", "worktree"],
  ])(
    "names the included fragment holding %s, with or without a top addendum",
    async (_label, text, variable) => {
      const { f, files } = await overlaid({
        "prompts/include/rules/part.md": `A part.\n${text}`,
        "prompts/top/initial/implementer.md": "{% include 'rules/part' %}\n",
        "prompts/top/resumed/implementer.md": "{% include 'rules/part' %}\n",
        "prompts/top/resumed/implementer.addendum.md": "An addendum.\n",
      });
      const warnings = (await promptFindings(f.input)).filter(
        (finding) => finding.key === "required-prompt",
      );
      expect(warnings).toContainEqual(
        required(files[0], `sample value of ${variable}:`),
      );
      expect(new Set(warnings.map((finding) => finding.file))).toEqual(
        new Set(files.slice(0, 1)),
      );
    },
  );

  it.each([
    ["an included fragment's base", "include/rules/part", 0],
    ["an included fragment's addendum", "include/rules/part", 1],
    ["a top's addendum", "top/initial/implementer", 1],
  ])(
    "names %s when it holds the failing variable",
    async (_l, stem, holder) => {
      const texts = ["A part.\n", "More.\n"];
      texts[holder] = "{{ worktree.name }}\n";
      const { f, files } = await overlaid({
        // The base of a top includes the fragment; a top under test replaces it.
        "prompts/top/initial/implementer.md": "{% include 'rules/part' %}\n",
        "prompts/include/rules/part.md": "A part.\n",
        [`prompts/${stem}.md`]: texts[0]!,
        [`prompts/${stem}.addendum.md`]: texts[1]!,
      });
      const file = files.find((path) =>
        path
          .split("\\")
          .join("/")
          .endsWith(holder === 0 ? `${stem}.md` : `${stem}.addendum.md`),
      );
      expect(await promptFindings(f.input)).toContainEqual(
        required(file, "sample value of worktree.name:"),
      );
    },
  );

  it.each([
    ["is empty", "{{ worktree.name }}\n", "", 0],
    ["repeats the base", "{{ worktree.name }}\n", "{{ worktree.name }}\n", 0],
    [
      "sits at a marker after a rewritten guard",
      "{% if defined(role) %}{% endif %}\n{% addendum %}\nMore.\n",
      "{{ worktree.name }}\n",
      1,
    ],
  ])(
    "names the file of the failing line when an addendum %s",
    async (_label, base, addendum, holder) => {
      const { f, files } = await overlaid({
        "prompts/top/initial/implementer.md": base,
        "prompts/top/initial/implementer.addendum.md": addendum,
      });
      expect(await promptFindings(f.input)).toContainEqual(
        required(files[holder], "sample value of worktree.name:"),
      );
    },
  );

  it.each(["resumed", "resumed-denovo"])(
    "refuses a broken %s top behind an initial top that only warns",
    async (variant) => {
      const { f, files } = await overlaid({
        "prompts/top/initial/implementer.md": "{{ worktree.name }}\n",
        [`prompts/top/${variant}/implementer.md`]: "{{ no_such_variable }}\n",
      });
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        required(files[1], "no_such_variable"),
      );
    },
  );

  it("refuses an unknown name that a sample failure would hide", async () => {
    const { f, files } = await overlaid({
      "prompts/top/initial/implementer.md":
        '{% include "rules/{{ role }}" %}{{ no_such_variable }}\n',
    });
    const err = await preflightRefusal(f.input);
    expect(err.findings).toContainEqual(required(files[0], "no_such_variable"));
  });

  it("refuses a constant include that a sample failure would hide", async () => {
    const { f, files } = await overlaid({
      "prompts/top/initial/implementer.md":
        "{{ worktree.name }}{% include 5 %}\n",
    });
    const err = await preflightRefusal(f.input);
    expect(err.findings).toContainEqual(required(files[0], "include 5"));
  });

  it("refuses a computed include that no value can satisfy", async () => {
    const { f, files } = await overlaid({
      "prompts/top/initial/implementer.md":
        '{% include "no-such-dir/{{ role }}" %}\n',
    });
    const err = await preflightRefusal(f.input);
    expect(err.findings).toContainEqual(required(files[0], "no-such-dir/"));
  });
});

describe("required prompts rendering configured config-static values", () => {
  const TARGET = "prompts/include/project-type/embedded.md";

  /** A launch whose config selects values the registry samples do not. */
  async function configured(overlays: Record<string, string>) {
    const f = await preflightFixture();
    // Config load accepts shipped types only, so set an overlay's type after it.
    f.input.configs = {
      ...f.configs,
      process: { ...f.configs.process, projectType: "embedded" },
    };
    const files = Object.entries({ [TARGET]: "Embedded.\n", ...overlays }).map(
      ([relative, text]) => writeOverlay(f.repo.dir, relative, text),
    );
    f.repo.commit("prompt overlays");
    return { f, files };
  }

  const inEvery = (text: string) =>
    Object.fromEntries(TEMPLATES.map((template) => [template, text]));

  const SELECTED = '{% include "project-type/{{ project_type }}" %}\n';

  it("refuses a missing target the configured value selects, naming each includer", async () => {
    const { f, files } = await configured({
      ...inEvery('{% include "rules/{{ project_type }}-notes" %}\n'),
      "prompts/include/rules/software-notes.md": "Notes.\n",
    });
    const err = await preflightRefusal(f.input);
    for (const file of files.slice(1, 1 + TEMPLATES.length)) {
      expect(err.findings).toContainEqual(
        required(file, "include/rules/embedded-notes"),
      );
    }
  });

  it.each([
    ["a syntax error", "{% if %}\n", "invalid value expression"],
    ["a missing include", "{% include 'rules/absent-z' %}\n", "rules/absent-z"],
    ["an unknown name", "{{ no_such_variable }}\n", "no_such_variable"],
  ])(
    "refuses a selected target with %s, naming the target",
    async (_label, text, needle) => {
      const { f, files } = await configured({
        ...inEvery(SELECTED),
        [TARGET]: text,
      });
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(required(files[0], needle));
    },
  );

  it("launches when the selected target renders", async () => {
    const { f } = await configured(inEvery(SELECTED));
    expect(
      (await promptFindings(f.input)).filter(
        (finding) => finding.key === "required-prompt",
      ),
    ).toEqual([]);
  });

  it("selects by the configured hierarchy depth, not the library default", async () => {
    const { f, files } = await configured({
      "prompts/include/rules/depth-1.md": "Flat.\n",
      "prompts/top/initial/implementer.md":
        '{% include "rules/depth-{{ depth }}" %}\n',
    });
    const err = await preflightRefusal(f.input);
    expect(err.findings).toContainEqual(
      required(files[2], "include/rules/depth-2"),
    );
  });

  // Case-insensitive filesystems (Windows, default macOS) resolve EMBEDDED to embedded.md.
  it.skipIf(process.platform === "win32" || process.platform === "darwin")(
    "refuses a render the configured value alone fails: a filtered include of it",
    async () => {
      const { f, files } = await configured(
        inEvery('{% include "project-type/{{ project_type | upcase }}" %}\n'),
      );
      const err = await preflightRefusal(f.input);
      for (const file of files.slice(1)) {
        expect(err.findings).toContainEqual(
          required(file, "cannot be rendered"),
        );
      }
    },
  );

  it("refuses a render the configured value alone fails: a property of it", async () => {
    const { f, files } = await configured(inEvery("{{ project_type.name }}\n"));
    const err = await preflightRefusal(f.input);
    for (const file of files.slice(1)) {
      expect(err.findings).toContainEqual(required(file, "cannot be rendered"));
    }
  });

  it.each([
    ["a dynamic include", "{{ role }}{% include worktree %}\n", "worktree"],
    [
      "a filtered computed include",
      '{{ worktree }}{% include "rules/{{ role | upcase }}" %}\n',
      "role",
    ],
    [
      "an include of an assigned local",
      "{{ role }}{% assign a = worktree %}{% assign b = a %}{% include b %}\n",
      "worktree",
    ],
    [
      "an include of a captured local",
      "{{ worktree }}{% capture a %}rules/{{ role }}{% endcapture %}{% include a %}\n",
      "role",
    ],
    [
      "an include mixing a configured and a sample value",
      '{% include "rules/{{ role }}/{{ project_type }}" %}\n',
      "role",
    ],
  ])(
    "warns on %s naming only the rejected variable",
    async (_label, text, variable) => {
      const { f, files } = await configured(inEvery(text));
      const warnings = (await promptFindings(f.input)).filter(
        (finding) => finding.key === "required-prompt",
      );
      for (const file of files.slice(1)) {
        expect(warnings).toContainEqual(
          required(file, `sample value of ${variable}:`),
        );
      }
    },
  );
});
