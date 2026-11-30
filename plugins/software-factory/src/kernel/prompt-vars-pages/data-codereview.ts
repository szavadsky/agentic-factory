/** The architect's code-review step prompt's variables. */

import type { PromptVariablesPage } from "./types.js";

export const CODEREVIEW_PAGE: PromptVariablesPage = {
  file: "codereview.md",
  prompt: "codereview",
  intro:
    "The architect's code-review step: a custom architect-flow step with `session: architect`, so it continues the architect's own session after its turn. It reviews the code landed since the architect's last turn and delivers `planReview` findings, which join the plan review's in the architect return. It never edits.",
  variables: {
    iteration: "1-based iteration number of this launch",
    intent_path: "path to the goal's `intent.md`",
    plan_path: "path to the goal plan; read-only this turn",
    checkout: "goal checkout; the review reads the repo from it",
    outcome_path: "path for the outcome file the harness asks for",
    validate_cmd: "absolute validate command; renderer default",
    outcome_schema: "outcome examples with `planReview`",
  },
};
