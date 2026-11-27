import { describe, expect, it } from "bun:test";
import { COMMAND_NAMES, dispatch } from "../../src/cli/dispatch.js";
import { ROOT_USAGE } from "../../src/cli/dispatch/usage.js";

async function captured(
  args: string[],
): Promise<{ code: number; out: string }> {
  const original = console.log;
  const lines: string[] = [];
  console.log = (...parts: unknown[]) => {
    lines.push(parts.map(String).join(" "));
  };
  try {
    return { code: await dispatch(args), out: lines.join("\n") };
  } finally {
    console.log = original;
  }
}

describe("CLI usage", () => {
  it("lists every command in the root usage and in its own help page", async () => {
    for (const command of COMMAND_NAMES) {
      expect(ROOT_USAGE).toMatch(new RegExp(`^  ${command}\\s`, "m"));
      const result = await captured([command, "--help"]);
      expect(result.code).toBe(0);
      expect(result.out).toContain(`factory ${command}`);
    }
  });
});
