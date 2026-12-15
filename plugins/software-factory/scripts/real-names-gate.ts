#!/usr/bin/env bun
/**
 * Real-names gate: fails when a harness, model or subscription name from
 * config/real-names.json appears under src/ or test/. The omp adapter is
 * the only place real names may remain; the name list itself is excluded.
 * Shipped kernel config (config/*.json) carries no harness names either;
 * the test manifest and the test quarantine list file paths, not config, and
 * are excluded too.
 * The openrouter.ai API endpoint is not a name: `openrouter` is not listed.
 *
 * The sibling self-improve plugin ships prompts, config and a skill to any
 * machine: its model, provider and subscription names (harness names may
 * describe the supported harnesses) and operator paths may appear only inside
 * the skill's fenced examples. Its other markdown (the run-config example
 * tables) is the operator's reference and is not scanned.
 *
 * Usage: bun scripts/real-names-gate.ts [package-dir]
 */
import fs from "node:fs";
import path from "node:path";
import { walkFiles } from "../src/core/files.js";
import { hostOs } from "../src/core/os/index.js";
import { escapeRegExp } from "../src/core/text.js";

const OMP_ADAPTER = "src/harness/omp";

/** Operator-owned markers: absolute roots and the worktree layer. */
const OPERATOR_MARKERS = ["/home/", "~/.local", "worktreeRoot:"];
const PLUGIN_DIR = "self-improve";

interface RealNames {
  harnesses: string[];
  models: string[];
  providers: string[];
  subscriptions: string[];
}

function loadRealNames(pkg: string): RealNames {
  return JSON.parse(
    fs.readFileSync(path.join(pkg, "config", "real-names.json"), "utf8"),
  ) as RealNames;
}

function lowered(names: readonly string[]): string[] {
  return names.map((n) => n.toLowerCase()).filter(Boolean);
}

function loadNames(raw: RealNames): string[] {
  return lowered([
    ...raw.harnesses,
    ...raw.models,
    ...raw.providers,
    ...raw.subscriptions,
  ]);
}

function isExcluded(rel: string): boolean {
  const normalized = hostOs().repoPath(rel);
  if (normalized.startsWith(`${OMP_ADAPTER}/`)) return true;
  if (normalized.endsWith("config/real-names.json")) return true;
  if (normalized.endsWith("config/test-suites.json")) return true;
  if (normalized.endsWith("config/test-quarantine.json")) return true;
  return false;
}

function patternFor(names: string[]): RegExp {
  return new RegExp(
    names
      .map((n) => `(?<![A-Za-z0-9])${escapeRegExp(n)}(?![A-Za-z0-9])`)
      .join("|"),
    "i",
  );
}

function scanFile(pkg: string, file: string, pattern: RegExp): number {
  const rel = path.relative(pkg, file);
  if (isExcluded(rel)) return 0;
  let hits = 0;
  const lines = fs.readFileSync(file, "utf8").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (pattern.test(line)) {
      console.error(`${hostOs().repoPath(rel)}:${i + 1}: ${line.trim()}`);
      hits++;
    }
  }
  return hits;
}

function scanKernelConfig(pkg: string, pattern: RegExp): number {
  let hits = 0;
  for (const file of walkFiles(path.join(pkg, "config"), (file) =>
    file.endsWith(".json"),
  )) {
    hits += scanFile(pkg, file, pattern);
  }
  return hits;
}

function scan(pkg: string, pattern: RegExp): number {
  let hits = 0;
  for (const root of [path.join(pkg, "src"), path.join(pkg, "test")]) {
    for (const file of walkFiles(root, (file) => file.endsWith(".ts"))) {
      hits += scanFile(pkg, file, pattern);
    }
  }
  return hits;
}

/** The plugin's shipped text: process config, prompts and the skill itself. */
function pluginFiles(plugin: string): string[] {
  return [
    path.join(plugin, "config", "process.yaml"),
    ...walkFiles(path.join(plugin, "prompts"), (file) => file.endsWith(".md")),
    ...walkFiles(path.join(plugin, "skills"), (file) =>
      file.endsWith("SKILL.md"),
    ),
  ].filter((file) => fs.existsSync(file));
}

/** Lines outside fenced blocks, numbered; fenced lines are the examples. */
function proseLines(file: string): { number: number; text: string }[] {
  let fenced = false;
  const prose: { number: number; text: string }[] = [];
  for (const [index, text] of fs
    .readFileSync(file, "utf8")
    .split("\n")
    .entries()) {
    if (text.trimStart().startsWith("```")) fenced = !fenced;
    else if (!fenced) prose.push({ number: index + 1, text });
  }
  return prose;
}

function scanPlugin(pkg: string, raw: RealNames): number {
  const plugin = path.join(pkg, "..", PLUGIN_DIR);
  const names = lowered([
    ...raw.models,
    ...raw.providers,
    ...raw.subscriptions,
  ]);
  if (!fs.existsSync(plugin) || names.length === 0) return 0;
  const pattern = patternFor(names);
  let hits = 0;
  for (const file of pluginFiles(plugin)) {
    const isSkill = file.endsWith("SKILL.md");
    for (const { number, text } of proseLines(file)) {
      const operator =
        isSkill && OPERATOR_MARKERS.some((m) => text.includes(m));
      if (!operator && !pattern.test(text)) continue;
      console.error(
        `${hostOs().repoPath(path.relative(plugin, file))}:${number}: ${text.trim()}`,
      );
      hits++;
    }
  }
  return hits;
}

function main(): number {
  const pkg = path.resolve(process.argv[2] ?? path.join(import.meta.dir, ".."));
  const raw = loadRealNames(pkg);
  const names = loadNames(raw);
  if (names.length === 0) {
    console.error("real-names-gate: empty name list");
    return 2;
  }
  const harnesses = lowered(raw.harnesses);
  const hits =
    scan(pkg, patternFor(names)) +
    (harnesses.length > 0 ? scanKernelConfig(pkg, patternFor(harnesses)) : 0) +
    scanPlugin(pkg, raw);
  if (hits > 0) {
    console.error(`real-names-gate: ${hits} real-name occurrence(s)`);
    return 1;
  }
  return 0;
}

if (import.meta.main) process.exit(main());
