/** Script and agent step names shared by the kernel's records and validators. */

/** Agent step of a tech-lead turn; slug-less, so it stays out of the item's turn count. */
export const TECH_LEAD_STEP = "techlead";
export const TECH_LEAD_REVIEW_PROMPT = "tech-lead-review";

/** A recorded step under its current name; older records say `plancheck`. */
export function currentStep(step: string): string {
  return step === "plancheck" ? TECH_LEAD_STEP : step;
}

/** Script step committing a stall turn's routes; one record per park-decision turn. */
export const STALL_ROUTES_STEP = "stall-routes";

/** Script step committing a plan-check turn's routes; one record per plan-check round. */
export const PLAN_CHECK_ROUTES_STEP = "plan-check-routes";

/** Script step applying an execution-review decision. */
export const EXECUTION_REVIEW_APPLY_STEP = "execution-review-apply";

/** Script step recording a cleanliness finding after a read-write turn commits. */
export const CLEANLINESS_STEP = "cleanliness";
