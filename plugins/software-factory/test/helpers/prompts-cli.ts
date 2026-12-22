import { dispatch } from "../../src/cli/dispatch.js";

/** Runs `factory prompts …` in-process and captures stdout and stderr. */
export async function runPrompts(args: string[]): Promise<{
  code: number;
  out: string;
  err: string;
}> {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...parts: unknown[]) => {
    logs.push(parts.map(String).join(" "));
  };
  console.error = (...parts: unknown[]) => {
    errors.push(parts.map(String).join(" "));
  };
  try {
    const code = await dispatch(["prompts", ...args]);
    return { code, out: logs.join("\n"), err: errors.join("\n") };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}
