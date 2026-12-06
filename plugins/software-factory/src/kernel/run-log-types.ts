/** The durable run log's paths. */

export interface RunLog {
  /** Absolute file the tee appends to, under the records root outside the goal tree. */
  path: string;
}

/** One agent turn as identified by the run log's boundary lines. */
export interface RunLogTurn {
  /** The iteration number of the turn. */
  iteration: number;
  /** The slug identifying the turn, when present. */
  slug?: string;
  /** The step name of the turn. */
  step: string;
  /** The round number of the turn. */
  round: number;
}
