/** One prompt process run, settled into the facts a turn is classified from. */

import { PromptProcessRun } from "./process-run.js";
import type { PromptProcessResult, PromptRunRequest } from "./types.js";

/** One prompt process: stream stdout into the parser, enforce the three tier bounds. */
export function runPromptProcess(
  request: PromptRunRequest,
): Promise<PromptProcessResult> {
  if (request.signal?.aborted) {
    return Promise.resolve({
      code: null,
      signal: null,
      stderr: "",
      timedOut: false,
      aborted: true,
    });
  }
  return new Promise<PromptProcessResult>((resolve) => {
    new PromptProcessRun(request, resolve).start();
  });
}
