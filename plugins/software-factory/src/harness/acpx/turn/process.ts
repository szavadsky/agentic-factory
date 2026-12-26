/** The prompt process entry: run one child under the turn's tier bounds. */

import type { SandboxCommand } from "../../../core/os/index.js";
import type { TurnRequest } from "../../types.js";
import type { AcpxRunConfig } from "../config.js";
import type { AcpxAgentRoute } from "../types.js";
import type { AcpxTranscriptParser } from "../transcript.js";
import { PromptProcessRun } from "./process-run.js";
import type { AcpxRuntime, PromptProcessResult } from "./types.js";
import type { AcpxSeam } from "./seam.js";

/** One prompt process: stream stdout into the parser, enforce the three tier bounds. */
export function runPromptProcess(
  runtime: AcpxRuntime,
  config: AcpxRunConfig,
  args: string[],
  cwd: string,
  timeouts: TurnRequest["timeouts"],
  parser: AcpxTranscriptParser,
  transcriptPath: string | undefined,
  signal?: AbortSignal,
  sessionName?: string,
  sandbox?: SandboxCommand,
  onDeadline?: TurnRequest["onDeadline"],
  prompt?: string,
  seam?: AcpxSeam,
  route?: AcpxAgentRoute,
): Promise<PromptProcessResult> {
  if (signal?.aborted) {
    return Promise.resolve({
      code: null,
      signal: null,
      stderr: "",
      timedOut: false,
      aborted: true,
    });
  }
  return new Promise<PromptProcessResult>((resolve) => {
    new PromptProcessRun(
      runtime,
      config,
      args,
      cwd,
      timeouts,
      parser,
      transcriptPath,
      signal,
      resolve,
      sessionName,
      sandbox,
      onDeadline,
      prompt,
      seam,
      route,
    ).start();
  });
}
