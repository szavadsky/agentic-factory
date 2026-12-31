import { describe, expect, it } from "bun:test";
import path from "node:path";
import { captureConsole } from "../helpers/console-capture.js";
import {
  runValidate,
  validRunConfig,
  withTmp,
  writeFile,
} from "../helpers/validate.js";

describe("factory validate prompt findings", () => {
  async function validateConfig(
    root: string,
    addendum: string,
    runExtra = "",
  ): Promise<{ code: number; err: string; warns: string }> {
    const file = writeFile(
      root,
      ".factory/run.yaml",
      `${validRunConfig()}${runExtra}`,
    );
    writeFile(
      root,
      ".factory/prompts/top/initial/implementer.addendum.md",
      addendum,
    );
    const capture = captureConsole(["warn"]);
    try {
      const result = await runValidate(undefined, ["--run-config", file]);
      return { ...result, warns: capture.text("warn") };
    } finally {
      capture.release();
    }
  }

  it(
    "warns on an over-budget render and passes, as a launch does",
    withTmp(async (root) => {
      const { code, err, warns } = await validateConfig(
        root,
        "x".repeat(20000),
      );
      expect(err).toBe("");
      expect(code).toBe(0);
      expect(warns).toContain("prompt contract: ");
      expect(warns).toContain("rendered top/initial/implementer is");
    }),
  );

  it(
    "warns on a config warning beside a prompt warning",
    withTmp(async (root) => {
      const { code, err, warns } = await validateConfig(
        root,
        "x".repeat(20000),
        "limits: { overallSemaphore: ghost-sem }\n",
      );
      expect(code).toBe(0);
      expect(err).toBe("");
      expect(warns).toContain('no semaphore named "ghost-sem"');
      expect(warns).toContain("rendered top/initial/implementer is");
    }),
  );

  it(
    "fails on a required prompt that cannot be rendered",
    withTmp(async (root) => {
      const { code, err } = await validateConfig(root, "{% if %}");
      expect(code).toBe(1);
      expect(err).toContain("implementer.addendum.md");
    }),
  );

  it(
    "fails once on a prompt no layer has, without an overlay",
    withTmp(async (root) => {
      const run = writeFile(root, ".factory/run.yaml", validRunConfig());
      const file = writeFile(
        root,
        ".factory/process.yaml",
        "pm:\n  steps:\n    - { id: derive }\n    - { id: triage, prompt: triage-typo, alias: pm }\n",
      );
      const { code, err } = await runValidate(file, ["--run-config", run]);
      expect(code).toBe(1);
      expect(err).toContain(
        `${file}: required-prompt: pm flow step "triage": prompt "triage-typo" cannot be rendered`,
      );
      expect(err.match(/"triage-typo" not found/g)).toHaveLength(1);
    }),
  );
});

describe("factory validate with several files", () => {
  it(
    "reports every file's findings, past unreadable ones, and exits 1",
    withTmp(async (root) => {
      const valid = writeFile(root, "class.yaml", "class: task\n");
      const missing = path.join(root, "infra.yaml");
      const bad = writeFile(root, "holds/h1.yaml", "slugs: not-an-array\n");
      const result = await runValidate(bad, [valid, missing]);
      expect(result.code).toBe(1);
      expect(result.out).toContain(`${valid}: valid`);
      expect(result.err).toContain(`no such file: ${missing}`);
      expect(result.err).toContain(`${missing}: invalid`);
      expect(result.err).toContain(`${bad}: must be`);
      expect(result.err).toContain(`${bad}: invalid`);
      expect(result.err).not.toContain(`${valid}: invalid`);
    }),
  );

  it(
    "exits 0 when every file is valid",
    withTmp(async (root) => {
      const first = writeFile(root, "class.yaml", "class: task\n");
      const second = writeFile(
        root,
        "holds/h1.yaml",
        "slugs: []\ngoal: true\n",
      );
      const result = await runValidate(second, [first]);
      expect(result.err).toBe("");
      expect(result.code).toBe(0);
      expect(result.out).toContain(`${first}: valid`);
      expect(result.out).toContain(`${second}: valid`);
    }),
  );
});
