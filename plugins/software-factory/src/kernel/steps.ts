/** Script and agent step names shared by the kernel's records and validators. */

/** Agent step of a plan-checker turn; slug-less, so it stays out of the item's turn count. */
export const PLAN_CHECK_STEP = "plancheck";

/** Script step committing a stall turn's routes; one record per park-decision turn. */
export const STALL_ROUTES_STEP = "stall-routes";

/** Script step committing a plan-check turn's routes; one record per checker round. */
export const PLAN_CHECK_ROUTES_STEP = "plan-check-routes";
