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

  it("renders lease run options before the -- <command> tail", async () => {
    for (const args of [
      ["lease", "run", "--help"],
      ["lease", "--help"],
    ]) {
      const result = await captured(args);
      expect(result.code).toBe(0);
      const line = result.out
        .split("\n")
        .find((entry) => entry.includes("factory lease run "));
      expect(line).toBeDefined();
      const optIdx = line!.indexOf("--semaphore <name[=max]>");
      const tailIdx = line!.indexOf("-- <command> [args...]");
      expect(optIdx).toBeGreaterThan(-1);
      expect(tailIdx).toBeGreaterThan(optIdx);
    }
  });
});
