import { type CliDeps, dispatch } from "../../src/cli/dispatch.js";
import { captureConsole } from "../helpers/console-capture.js";

export interface Captured {
  code: number;
  out: string;
}

/** Capture both streams: dispatch reports argument and validation errors on stderr. */
export async function captured(fn: () => Promise<number>): Promise<Captured> {
  const capture = captureConsole(["log", "error"]);
  try {
    return { code: await fn(), out: capture.lines().join("\n") };
  } finally {
    capture.release();
  }
}

/** Run `dispatch` with stdout and stderr captured separately. */
export async function runDispatch(
  args: string[],
  deps: CliDeps = {},
): Promise<{ code: number; out: string; err: string }> {
  const capture = captureConsole(["log", "error"]);
  try {
    const code = await dispatch(args, deps);
    return { code, out: capture.text("log"), err: capture.text("error") };
  } finally {
    capture.release();
  }
}
