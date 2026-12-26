/** Per-prompt process attribution state: the start view and the exit view a crash needs. */

import type { AcpxTranscriptParser } from "../transcript.js";
import type { AcpxProcessSample, AcpxProcessTrace } from "../types.js";
import { sampleAcpxProcesses } from "./processes.js";

/**
 * Samples one prompt's processes at start and at exit. The split stops that
 * are not crashes are named here: a timeout or cancellation ended the child
 * itself, and a settled result with no ACP error is not a crash.
 */
export class AcpxProcessTracer {
  private startView: AcpxProcessSample | undefined;
  private recordId: string | undefined;

  constructor(
    private readonly sessionName: string | undefined,
    private readonly homeDir?: string,
  ) {}

  /** Records the start view once the prompt child has a pid. */
  start(cliPid: number): void {
    const sessionName = this.sessionName;
    if (!sessionName) return;
    const sampled = sampleAcpxProcesses({
      sessionName,
      cliPid,
      ...(this.homeDir !== undefined ? { homeDir: this.homeDir } : {}),
    });
    this.startView = sampled.sample;
    this.recordId = sampled.recordId;
  }

  /** The exit view when the stop can still be a crash; otherwise nothing. */
  end(
    cliPid: number,
    parser: Pick<AcpxTranscriptParser, "hasPromptResult" | "result">,
    timedOut: boolean,
    aborted: boolean,
  ): AcpxProcessTrace | undefined {
    const sessionName = this.sessionName;
    const start = this.startView;
    if (!sessionName || !start || timedOut || aborted) return undefined;
    if (parser.hasPromptResult() && parser.result().errors.length === 0) {
      return undefined;
    }
    const sampled = sampleAcpxProcesses({
      sessionName,
      cliPid,
      ...(this.homeDir !== undefined ? { homeDir: this.homeDir } : {}),
      ...(this.recordId !== undefined ? { recordId: this.recordId } : {}),
    });
    const startView = start.cliPid === cliPid ? start : { ...start, cliPid };
    return { start: startView, end: sampled.sample };
  }
}
