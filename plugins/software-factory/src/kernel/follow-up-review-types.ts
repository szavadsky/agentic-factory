/** Shared types for plan-checker follow-up review verdicts. */

export type FollowUpReviewAction = "keep" | "shrink" | "drop" | "not-run";

export interface FollowUpReviewVerdict {
  action: FollowUpReviewAction;
  reason: string;
  seq: number;
}
