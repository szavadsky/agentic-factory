import { describe, expect, it, setDefaultTimeout } from "bun:test";
import fs from "node:fs";
import {
  preflightFixture,
  preflightRefusal,
  promptFindings,
  writeOverlay,
} from "./preflight-helpers.js";

setDefaultTimeout(60_000);

describe("kernel message templates in launch preflight", () => {
  const canDropRead = process.platform !== "win32" && process.getuid?.() !== 0;

  it.each([
    ["a syntax error", "{% if broken %}\n"],
    ["an unresolved include", "{% include 'rules/absent-from-message' %}\n"],
  ])(
    "refuses a message template overlay with %s, naming its file",
    async (_, text) => {
      const f = await preflightFixture();
      try {
        const file = writeOverlay(
          f.repo.dir,
          "prompts/top/messages/resume.md",
          text,
        );
        f.repo.commit("broken kernel message template");
        const err = await preflightRefusal(f.input);
        expect(err.findings).toContainEqual(
          expect.objectContaining({ file, key: "required-prompt" }),
        );
      } finally {
        f.repo.cleanup();
      }
    },
  );

  it.skipIf(!canDropRead)(
    "refuses an unreadable message template overlay, naming its file",
    async () => {
      const f = await preflightFixture();
      const file = writeOverlay(
        f.repo.dir,
        "prompts/top/messages/merge-conflict.md",
        "Resolve the conflict in the worktree.\n",
      );
      try {
        f.repo.commit("unreadable kernel message template");
        fs.chmodSync(file, 0o000);
        const err = await preflightRefusal(f.input);
        expect(err.findings).toContainEqual(
          expect.objectContaining({ file, key: "required-prompt" }),
        );
      } finally {
        fs.chmodSync(file, 0o644);
        f.repo.cleanup();
      }
    },
  );

  it("warns when only sample values are missing, naming the file and variable", async () => {
    const f = await preflightFixture();
    try {
      const file = writeOverlay(
        f.repo.dir,
        "prompts/top/messages/gate-last-call.md",
        "Last call for {{ runtime_only_value }}.\n",
      );
      f.repo.commit("message template needing a runtime value");
      expect(await promptFindings(f.input)).toContainEqual(
        expect.objectContaining({
          file,
          key: "required-prompt",
          scope: "prompt-contract",
          message: expect.stringContaining("runtime_only_value"),
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("keeps a contract finding on a readable message template a warning", async () => {
    const f = await preflightFixture();
    try {
      const file = writeOverlay(
        f.repo.dir,
        "prompts/top/messages/resume.md",
        "Resume this turn.\n",
      );
      f.repo.commit("readable message template without definitions");
      expect(await promptFindings(f.input)).toContainEqual(
        expect.objectContaining({
          file,
          key: "definitions-block",
          scope: "prompt-contract",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
});
