/** Prompt provenance lint: provenance/downstream cues in prompt bodies. */

import { loadAllowlist } from "./allowlist.js";
import type { PromptInventory } from "./prompt-inventory.js";

const ALLOWLIST_REL = "config/prompt-provenance-allowlist.json";

/**
 * Provenance/downstream cues cut by `prompt-cut-restatements`: what the script
 * or kernel does with the turn's work, and who reads it next. Enforcement
 * consequences (`the script rejects ...`) and stop semantics (`the kernel
 * stopped ...`) carry payload and stay out of the verb lists.
 */
const PROVENANCE_CUES: readonly RegExp[] = [
  /\bscript\s+(renders?|hands?|sends?|commits?|reaches?)\b/i,
  /\bscript's\s+[a-z]+\b/i,
  /\bkernel\s+(resolves?|runs?)\b/i,
  /\bnext\s+(?:[A-Za-z]+\s+){1,2}reads?\b/i,
  /\bin\s+a\s+return\s+turn\b/i,
];

/** One prompt inventory and the path its files are reported and allowlisted under. */
export type PromptInventorySource = {
  /** Report prefix, e.g. `prompts` or `plugins/self-improve/prompts`. */
  label: string;
  inventory: PromptInventory;
};

/** Every provenance problem across the inventories, one line each. */
export function provenanceProblems(
  sources: readonly PromptInventorySource[],
  root: string,
): string[] {
  const allowlist = loadAllowlist(root, ALLOWLIST_REL);
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const { label, inventory } of sources) {
    for (const fragment of inventory.fragments) {
      const rel = `${label}/${fragment.file}`;
      const hits: Array<{ line: number; sample: string }> = [];
      fragment.text.split("\n").forEach((text, index) => {
        for (const cue of PROVENANCE_CUES) {
          const match = text.match(cue);
          if (match) hits.push({ line: index + 1, sample: match[0].trim() });
        }
      });
      if (hits.length === 0) continue;
      seen.add(rel);
      if (rel in allowlist) continue;
      for (const hit of hits) {
        problems.push(
          `prompt provenance lint: ${rel}:${hit.line} carries a provenance cue (${JSON.stringify(hit.sample)}); cut the clause or allowlist the file in ${ALLOWLIST_REL}`,
        );
      }
    }
  }
  for (const entry of Object.keys(allowlist).sort()) {
    if (!seen.has(entry)) {
      problems.push(
        `prompt provenance lint: stale allowlist entry "${entry}" in ${ALLOWLIST_REL}`,
      );
    }
  }
  return problems;
}
