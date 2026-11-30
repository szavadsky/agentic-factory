/** The front pages: the classifier's turn and the task type follow-up. */

import type { PromptVariablesPage } from "./types.js";

export const FRONT_PROMPT_VARIABLES: readonly PromptVariablesPage[] = [
  {
    file: "front.md",
    prompt: "front",
    variables: {
      iteration: "1-based iteration number of this launch",
      intent_path: "path to the goal's `intent.md`",
      plan_path: "path to the goal's own markdown plan; may not exist yet",
      tasks_dir: "directory where the one task file is written, `<slug>.md`",
      class_path:
        "path to `class.yaml`: `{ class: trivial|task|bigger, slug? }` beside the plan",
      pack_path:
        "path to the iteration context pack the front writes: the architect's input on `bigger`, the implementer's briefing on `trivial`/`task`",
      checkout: "path to the stable goal checkout the front reads",
      setup_command: "repository setup command; `none` when not needed",
      gate_commands:
        "configured gate commands as `- id: command` lines; `none` when empty",
      outcome_path:
        "path where the outcome file must be written when the harness asks for a file",
      validate_cmd:
        "absolute `bun <build>/bin/factory.ts validate` for this launch; renderer default",
      outcome_schema:
        "outcome examples from the kernel schema; renderer default",
      task_frontmatter:
        "frontmatter YAML skeleton from the kernel schema; renderer default",
      task_types:
        "configured task types, one block per group in config order (the group's when-to-issue line, then its types with their flow, kind, output schema, nogit/promote flags and use-when); renderer default",
      tiers: "run-config alias names; renderer default",
      code_map_path:
        "absolute path of the code map a `when: [bigger]` scout step writes; the file may not exist yet when the front runs",
    },
  },
  {
    file: "front-type.md",
    prompt: "front-type",
    variables: {
      iteration: "1-based iteration number of this launch",
      intent_path: "path to the goal's `intent.md`",
      plan_path: "path to the goal's own markdown plan; may not exist yet",
      tasks_dir: "directory where the one task file is written, `<slug>.md`",
      class_path:
        "path to `class.yaml`: `{ class: trivial|task|bigger, slug? }` beside the plan",
      pack_path:
        "path to the iteration context pack the front writes: the architect's input on `bigger`, the implementer's briefing on `trivial`/`task`",
      checkout: "path to the stable goal checkout the front reads",
      setup_command: "repository setup command; `none` when not needed",
      gate_commands:
        "configured gate commands as `- id: command` lines; `none` when empty",
      outcome_path:
        "path where the outcome file must be written when the harness asks for a file",
      validate_cmd:
        "absolute `bun <build>/bin/factory.ts validate` for this launch; renderer default",
      outcome_schema:
        "outcome examples from the kernel schema; renderer default",
      task_frontmatter:
        "frontmatter YAML skeleton from the kernel schema; renderer default",
      task_types:
        "configured task types, one block per group in config order (the group's when-to-issue line, then its types with their flow, kind, output schema, nogit/promote flags and use-when); renderer default",
      tiers: "run-config alias names; renderer default",
      class_types:
        "the configured development types each front class may write, rendered by this follow-up turn",
      code_map_path:
        "absolute path of the code map a `when: [bigger]` scout step writes; the file may not exist yet when the front runs",
    },
  },
];
