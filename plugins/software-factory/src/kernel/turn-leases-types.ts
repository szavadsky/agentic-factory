/** Options for one turn/script lease acquisition. */
export interface TurnLeaseOptions {
  signal?: AbortSignal;
  waitMs?: number;
  waitsPath?: string;
  priority?: number;
}
