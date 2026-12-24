import { describe, expect, it } from "bun:test";
import { gateTiersText } from "../../src/kernel/infra.js";
import { INTENT_EDIT_RULE } from "../../src/kernel/pm/rules.js";
import {
  preflightFixture,
  preflightRefusal,
  promptFindings,
  RUN_HEAD_NO_HIGHEST,
  writeOverlay,
} from "./preflight-helpers.js";

describe("configured prompt variables in required-prompt preflight", () => {
  const VARIANTS = ["initial", "resumed", "resumed-denovo"] as const;
  const CANDIDATE = "prompts/include/picked/placeholder.md";

  const required = (file: string | undefined, needle: string) =>
    expect.objectContaining({
      file,
      key: "required-prompt",
      message: expect.stringContaining(needle),
    });

  const computed = (variable: string): Record<string, string> =>
    Object.fromEntries(
      VARIANTS.map((variant) => [
        `prompts/top/${variant}/implementer.md`,
        `{% include "picked/{{ ${variable} }}" %}\n`,
      ]),
    );

  async function overlaid(overlays: Record<string, string>) {
    const f = await preflightFixture();
    const files = Object.entries(overlays).map(([relative, text]) =>
      writeOverlay(f.repo.dir, relative, text),
    );
    f.repo.commit("prompt overlays");
    return { f, files };
  }

  it.each([
    ["gate_tiers", () => gateTiersText()],
    ["intent_edit_rules", () => INTENT_EDIT_RULE.text],
  ])(
    "refuses a missing computed target %s selects with its real turn value in every variant",
    async (variable, value) => {
      const { f, files } = await overlaid({
        ...computed(variable),
        [CANDIDATE]: "Candidate.\n",
      });
      const err = await preflightRefusal(f.input);
      for (const file of files.slice(0, VARIANTS.length)) {
        expect(err.findings).toContainEqual(
          required(file, `include/picked/${value()}`),
        );
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "accepts a computed target gate_tiers selects in every variant",
    async () => {
      const { f } = await overlaid({
        ...computed("gate_tiers"),
        [`prompts/include/picked/${gateTiersText()}.md`]: "Selected.\n",
      });
      const refusals = (await promptFindings(f.input)).filter(
        (finding) => finding.key === "required-prompt",
      );
      expect(refusals).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses a broken computed target gate_tiers selects, naming the target file in every variant",
    async () => {
      const { f, files } = await overlaid({
        ...computed("gate_tiers"),
        [`prompts/include/picked/${gateTiersText()}.md`]: "{% if %}\n",
      });
      const err = await preflightRefusal(f.input);
      const refusals = err.findings.filter(
        (finding) =>
          finding.file === files.at(-1) &&
          finding.key === "required-prompt" &&
          finding.message.includes("invalid value expression"),
      );
      expect(refusals).toHaveLength(VARIANTS.length);
    },
  );

  it.each(["slow_gates", "subagents"])(
    "keeps %s sample-classified: a missing computed target warns with file and variable",
    async (variable) => {
      const { f, files } = await overlaid({
        "prompts/top/initial/implementer.md": `{% include "picked/{{ ${variable} }}" %}\n`,
        [CANDIDATE]: "Candidate.\n",
      });
      expect(await promptFindings(f.input)).toContainEqual(
        expect.objectContaining({
          file: files[0],
          key: "required-prompt",
          scope: "prompt-contract",
          message: expect.stringContaining(`sample value of ${variable}:`),
        }),
      );
    },
  );

  it("keeps threshold sample-classified when sagaTaskCount is unset", async () => {
    const { f, files } = await overlaid({
      "prompts/top/initial/implementer.md":
        '{% include "picked/{{ threshold }}" %}\n',
      [CANDIDATE]: "Candidate.\n",
    });
    const configs = {
      ...f.input.configs,
      process: { ...f.input.configs.process },
    };
    delete configs.process.sagaTaskCount;
    f.input.configs = configs;
    expect(await promptFindings(f.input)).toContainEqual(
      expect.objectContaining({
        file: files[0],
        key: "required-prompt",
        scope: "prompt-contract",
        message: expect.stringContaining("sample value of threshold:"),
      }),
    );
  });

  it("classifies threshold configured when sagaTaskCount is set", async () => {
    const f = await preflightFixture(
      undefined,
      undefined,
      "sagaTaskCount: 33\n",
    );
    const file = writeOverlay(
      f.repo.dir,
      "prompts/top/initial/implementer.md",
      '{% include "picked/{{ threshold }}" %}\n',
    );
    writeOverlay(f.repo.dir, CANDIDATE, "Candidate.\n");
    f.repo.commit("prompt overlays");
    const err = await preflightRefusal(f.input);
    expect(err.findings).toContainEqual(required(file, "include/picked/33"));
  });

  it("renders slow_prompt_summary from the configured slow prompt", async () => {
    const f = await preflightFixture(
      `${RUN_HEAD_NO_HIGHEST}slowFastGate:\n  mode: steer\n  slow:\n    prompt: "Run the browser suite."\n`,
    );
    writeOverlay(
      f.repo.dir,
      "prompts/top/initial/implementer.md",
      '{% include "picked/{{ slow_prompt_summary }}" %}\n',
    );
    writeOverlay(
      f.repo.dir,
      "prompts/include/picked/Run the browser suite..md",
      "Selected.\n",
    );
    f.repo.commit("slow prompt overlays");
    const refusals = (await promptFindings(f.input)).filter(
      (finding) => finding.key === "required-prompt",
    );
    expect(refusals).toEqual([]);
  });

  it("keeps shipped required prompts accepted", async () => {
    const f = await preflightFixture();
    const refusals = (await promptFindings(f.input)).filter(
      (finding) => finding.key === "required-prompt",
    );
    expect(refusals).toEqual([]);
  });
});
