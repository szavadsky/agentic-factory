/** One verdict turn's unjudged tree delta, against the tree the author left. */
export interface VerdictEditDelta {
  step: string;
  seq: number;
  tree: string;
  priorTree: string;
}
