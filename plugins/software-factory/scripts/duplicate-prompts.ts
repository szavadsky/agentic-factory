import fs from "node:fs";
import path from "node:path";
import { walkFiles } from "../src/core/files.js";

const MIN_WORDS = 30;

function promptFiles(dir: string): string[] {
  return walkFiles(
    dir,
    (file) => file.endsWith(".md") && path.basename(file) !== "README.md",
  );
}

/** The words of each literal passage between template tags. */
function literalPassages(source: string): string[][] {
  return source
    .split(/\{%[\s\S]*?%\}|\{\{[\s\S]*?\}\}/)
    .map((passage) => passage.split(/\s+/).filter(Boolean));
}

/** One problem per run of `words` already seen, whatever its length. */
function repeatedRuns(
  words: readonly string[],
  file: string,
  firstSeen: Map<string, string>,
): string[] {
  const problems: string[] = [];
  let previous: string | undefined;
  for (let start = 0; start + MIN_WORDS <= words.length; start++) {
    const run = words.slice(start, start + MIN_WORDS).join(" ");
    const original = firstSeen.get(run);
    if (original === undefined) firstSeen.set(run, file);
    else if (original !== previous) {
      problems.push(
        `prompt lint: repeated text in ${file} and ${original}; extract an include: ${run.slice(0, 80)}…`,
      );
    }
    previous = original;
  }
  return problems;
}

/** Compares template sources, not renders: including one fragment twice is reuse. */
export function duplicatePromptProblems(dirs: readonly string[]): string[] {
  const firstSeen = new Map<string, string>();
  return dirs
    .flatMap(promptFiles)
    .flatMap((file) =>
      literalPassages(fs.readFileSync(file, "utf8")).flatMap((words) =>
        repeatedRuns(words, file, firstSeen),
      ),
    );
}
