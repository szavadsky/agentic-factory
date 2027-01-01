/** Config-static prompt variables a launch's config fixes before any turn runs. */

import { frontClassTypesVar } from "./front-type.js";
import type { ConfigBundle } from "./types.js";
import { DEFAULT_HIERARCHY_DEPTH } from "./types.js";

/**
 * The values the config fixes beyond the prompt library's launch defaults,
 * for renders that precede a turn: the dry run and the required-prompt check.
 */
export function configPromptVars({
  process,
  repo,
}: ConfigBundle): Record<string, string> {
  return {
    setup_command: repo.setup.join(" && ") || "none",
    gate_commands:
      repo.gates.map((gate) => `- ${gate.id}: ${gate.command}`).join("\n") ||
      "none",
    class_types: frontClassTypesVar(process.taskTypes, process.flows),
    depth: String(process.hierarchy?.depth ?? DEFAULT_HIERARCHY_DEPTH),
    ...(process.sagaTaskCount === undefined
      ? {}
      : { threshold: String(process.sagaTaskCount) }),
  };
}
