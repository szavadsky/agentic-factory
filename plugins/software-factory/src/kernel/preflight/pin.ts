/**
 * The pin gate: one `gate.yaml` per pinned build, written by promote after it
 * gates the clean export. A launch reads its own pin: it refuses a pin with no
 * record or an unreadable one, refuses an unpromoted self-build tree, and warns
 * on a red gate or a red latest promotion.
 */

import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { canonicalPath } from "../../core/fs.js";
import { parseRecord } from "../findings.js";
import { pinsRoot } from "../pins-root.js";
import type { PinFinding, PinGate } from "./types.js";

/** The record promote writes at the pin build's root. */
export const PIN_GATE_FILE = "gate.yaml";

/** The promote command a self-build refusal and red-gate warning name. */
export const PROMOTE_COMMAND = "bootstrap/promote.sh";

/** The ways on after a red gate, named by both red-pin and red-promotion warnings. */
export const RED_GATE_REMEDY = `Repair or steer, then promote again (${PROMOTE_COMMAND}).`;

/**
 * True when `repoRoot` is a self-build checkout: it carries both the promote
 * script and this package's manifest.
 */
export function isSelfBuildRepo(repoRoot: string): boolean {
  return (
    fs.existsSync(path.join(repoRoot, PROMOTE_COMMAND)) &&
    fs.existsSync(
      path.join(repoRoot, "plugins", "software-factory", "package.json"),
    )
  );
}

const verdictSchema = z.enum(["pass", "fail"]);

/**
 * One pin's gate result. The writer serialises JSON, which is YAML, so the
 * reader parses it with the same parser as every other artifact.
 *
 * `typecheck` and `tests` are the original two gates; `format`, `lint` and
 * `schemaValidation` were added when promote began running every declared
 * gate. They are optional so a pin built before them still reads as a record
 * of the gates it did run rather than as a malformed file.
 */
export const pinGateSchema = z
  .object({
    rev: z.string().min(1),
    typecheck: verdictSchema,
    tests: verdictSchema,
    format: verdictSchema.optional(),
    lint: verdictSchema.optional(),
    schemaValidation: verdictSchema.optional(),
    at: z.iso.datetime(),
  })
  .strict();

/** Every verdict key, in the order a red gate names them. */
type PinGateVerdictKey = Exclude<keyof PinGate, "rev" | "at">;
const VERDICT_KEYS: readonly PinGateVerdictKey[] = [
  "typecheck",
  "tests",
  "format",
  "lint",
  "schemaValidation",
];

/**
 * The pin build a package directory is, or undefined when it is no pin. A
 * build sits directly under the pins root; the sibling `current` symlink
 * promote maintains also marks a root relocated without the environment.
 */
export function pinBuildOf(
  packageDir: string,
  pinsDir: string = pinsRoot(),
): string | undefined {
  const build = path.resolve(packageDir);
  const parent = path.dirname(build);
  if (canonicalPath(parent) === canonicalPath(pinsDir)) return build;
  const current = fs.lstatSync(path.join(parent, "current"), {
    throwIfNoEntry: false,
  });
  return current?.isSymbolicLink() ? build : undefined;
}

type GateRead = { ok: true; gate: PinGate } | { ok: false; problem: string };

/** One pin's recorded gate, or why the file cannot be trusted. */
function readGate(build: string): GateRead {
  const file = path.join(build, PIN_GATE_FILE);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT")
      return {
        ok: false,
        problem: "gate.yaml is missing (a pin built before the gate record)",
      };
    return {
      ok: false,
      problem: `gate.yaml is unreadable: ${(err as Error).message}`,
    };
  }
  const parsed = parseRecord(text, pinGateSchema);
  if (!parsed.ok) {
    const detail =
      parsed.kind === "yaml" ? parsed.message : parsed.findings.join("; ");
    return {
      ok: false,
      problem: `gate.yaml is invalid: ${detail}`,
    };
  }
  const name = path.basename(build);
  // A build is named by its rev; a record copied from another pin must not pass.
  if (/^[0-9a-f]{7,40}$/.test(name) && parsed.data.rev !== name)
    return {
      ok: false,
      problem: `gate.yaml records rev ${parsed.data.rev}, not this build ${name}`,
    };
  return { ok: true, gate: parsed.data };
}

/** The remedy named when a pin's record is missing or unreadable. */
const REMEDY = "Re-promote the revision.";

function redGateVerdicts(gate: PinGate): PinGateVerdictKey[] {
  return VERDICT_KEYS.filter((key) => gate[key] === "fail");
}

function formatRedGate(
  gate: PinGate,
  red: readonly PinGateVerdictKey[],
): string {
  const failed = red.map((key) => `${key} fail`).join(", ");
  return `${failed} (recorded ${gate.at}, rev ${gate.rev})`;
}

/**
 * The current pinned build's resolved directory when `pins/current` points to
 * an existing directory, else undefined.
 */
function currentPinPath(pinsDir: string): string | undefined {
  const link = path.join(pinsDir, "current");
  if (!fs.existsSync(link)) return undefined;
  try {
    return fs.realpathSync(link);
  } catch {
    return undefined;
  }
}

/**
 * Refusal when a self-build launch runs directly from an unpromoted tree,
 * whether no promoted build exists or one is installed beside it.
 */
export function unpromotedBuildFinding(
  packageDir: string,
  pinsDir: string = pinsRoot(),
): PinFinding {
  const resolved = path.resolve(packageDir);
  const current = currentPinPath(pinsDir);
  const installed =
    current === undefined
      ? "no promoted build installed"
      : `promoted build installed at ${current}`;
  return {
    refuses: true,
    message: `self-build cannot launch from unpromoted tree ${resolved} (${installed}); run ${PROMOTE_COMMAND} and launch from the pinned build.`,
  };
}

/**
 * Undefined when the pin's recorded gate is all-pass. A record that cannot be
 * read refuses; a red one warns, naming the failing gates.
 */
export function pinFinding(build: string): PinFinding | undefined {
  const read = readGate(build);
  if (!read.ok)
    return {
      refuses: true,
      message: `pin ${build} cannot launch: ${read.problem}. ${REMEDY}`,
    };
  const gate = read.gate;
  const red = redGateVerdicts(gate);
  if (red.length === 0) return undefined;
  return {
    refuses: false,
    message: `pin ${build} gate red: ${formatRedGate(gate, red)}. ${RED_GATE_REMEDY}`,
  };
}

interface PinGateEntry {
  build: string;
  gate: PinGate;
  mtimeNs: bigint;
}

/**
 * Reads every valid `gate.yaml` directly under `pinsDir`, returning the most
 * recently written promotion (by `gate.at`, then file mtime). Missing,
 * unreadable or malformed records are skipped so status stays up.
 */
function latestPromotion(pinsDir: string): PinGateEntry | undefined {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(pinsDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  let latest: PinGateEntry | undefined;
  for (const entry of entries) {
    if (entry.name === "current" || entry.name.startsWith(".")) continue;
    if (!entry.isDirectory()) continue;
    const build = path.join(pinsDir, entry.name);
    const read = readGate(build);
    if (!read.ok) continue;
    let mtimeNs: bigint;
    try {
      mtimeNs = fs.statSync(path.join(build, PIN_GATE_FILE), {
        bigint: true,
      }).mtimeNs;
    } catch {
      continue;
    }
    const atMs = Date.parse(read.gate.at);
    const latestMs = latest
      ? Date.parse(latest.gate.at)
      : Number.NEGATIVE_INFINITY;
    if (
      latest === undefined ||
      atMs > latestMs ||
      (atMs === latestMs && mtimeNs > latest.mtimeNs)
    ) {
      latest = { build, gate: read.gate, mtimeNs };
    }
  }
  return latest;
}

/**
 * Warning for `factory status` when the most recent promotion under `pinsDir`
 * is red; undefined when no pin exists or the latest promotion passed.
 */
export function redPromotionWarning(
  pinsDir: string = pinsRoot(),
): string | undefined {
  const latest = latestPromotion(pinsDir);
  if (latest === undefined) return undefined;
  const red = redGateVerdicts(latest.gate);
  if (red.length === 0) return undefined;
  const current = currentPinPath(pinsDir);
  const currentNote =
    current === undefined
      ? "no current build is linked"
      : canonicalPath(current) === canonicalPath(latest.build)
        ? `current still points at ${current}`
        : `current stays on ${current}`;
  return `last promotion ${latest.build} gate red: ${formatRedGate(latest.gate, red)}; ${currentNote}. ${RED_GATE_REMEDY}`;
}
