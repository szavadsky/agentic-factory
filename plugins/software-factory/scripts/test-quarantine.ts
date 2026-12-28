/**
 * The per-platform test-file quarantine, config/test-quarantine.json: whole
 * files the tests gate omits on one platform while their owner task fixes
 * them. `scripts/check-test-suites.ts` validates every entry; the runners
 * omit the host platform's files exactly like CI/CD skips.
 */
import fs from "node:fs";
import path from "node:path";
import type { HostPlatform } from "../src/core/os/types.js";
import type { TestSuite } from "../src/core/test-suites.js";
import type {
  QuarantineEntry,
  TestQuarantine,
} from "./test-quarantine-types.js";

/** Every platform a quarantine list may name. */
const PLATFORMS: readonly HostPlatform[] = ["linux", "darwin", "windows"];

/** The package-relative path of the quarantine manifest. */
export function quarantinePath(pkg: string): string {
  return path.join(pkg, "config", "test-quarantine.json");
}

function emptyQuarantine(): TestQuarantine {
  return { linux: [], darwin: [], windows: [] };
}

function textField(entry: unknown, key: string): string {
  if (typeof entry !== "object" || entry === null) return "";
  const value = (entry as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

function toEntry(raw: unknown): QuarantineEntry {
  return {
    file: textField(raw, "file"),
    reason: textField(raw, "reason"),
    owner: textField(raw, "owner"),
  };
}

/**
 * The quarantine manifest of the package at `pkg`. A missing manifest
 * reads as no quarantine (fixture packages carry none); a present one is
 * parsed leniently per entry so `quarantineProblems` can name malformed
 * entries instead of the loader throwing on the first.
 */
export function loadQuarantine(pkg: string): TestQuarantine {
  const file = quarantinePath(pkg);
  if (!fs.existsSync(file)) return emptyQuarantine();
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<
    string,
    unknown
  >;
  const quarantine = emptyQuarantine();
  for (const platform of PLATFORMS) {
    const entries = parsed[platform];
    quarantine[platform] = Array.isArray(entries) ? entries.map(toEntry) : [];
  }
  return quarantine;
}

/** Package-relative files quarantined on `platform`. */
export function quarantinedFiles(
  quarantine: TestQuarantine,
  platform: HostPlatform,
): string[] {
  return quarantine[platform].map((entry) => entry.file);
}

/** Map of each suite file to the number of suites containing it. */
function suiteFileCounts(suites: readonly TestSuite[]): Map<string, number> {
  const suiteCount = new Map<string, number>();
  for (const suite of suites) {
    for (const file of suite.files) {
      suiteCount.set(file, (suiteCount.get(file) ?? 0) + 1);
    }
  }
  return suiteCount;
}

/**
 * Manifest violations for one entry: no file, reason or owner; a file
 * listed twice on one platform (`seen`); a file that is not a test file
 * on disk; a file in other than exactly one suite.
 */
function entryProblems(
  platform: HostPlatform,
  entry: QuarantineEntry,
  seen: Set<string>,
  exists: ReadonlySet<string>,
  suiteCount: ReadonlyMap<string, number>,
): string[] {
  const problems: string[] = [];
  const label = entry.file === "" ? "(empty file)" : entry.file;
  if (entry.file.trim() === "") {
    problems.push(`quarantine ${platform}: entry with empty file`);
  }
  if (seen.has(entry.file)) {
    problems.push(`quarantine ${platform}: duplicate entry for ${label}`);
  }
  seen.add(entry.file);
  if (entry.reason.trim() === "") {
    problems.push(`quarantine ${platform}: ${label} has no reason`);
  }
  if (entry.owner.trim() === "") {
    problems.push(`quarantine ${platform}: ${label} has no owner`);
  }
  if (entry.file === "") return problems;
  if (!exists.has(entry.file)) {
    problems.push(`quarantine ${platform}: ${entry.file} is not a test file`);
    return problems;
  }
  const count = suiteCount.get(entry.file) ?? 0;
  if (count !== 1) {
    problems.push(
      `quarantine ${platform}: ${entry.file} is in ${count} suites, expected exactly one`,
    );
  }
  return problems;
}

/**
 * Manifest violations: an entry with no file, reason or owner; a file
 * listed twice on one platform; a file that is not a test file on disk;
 * a file in other than exactly one suite.
 */
export function quarantineProblems(
  quarantine: TestQuarantine,
  suites: readonly TestSuite[],
  onDisk: readonly string[],
): string[] {
  const problems: string[] = [];
  const exists = new Set(onDisk);
  const suiteCount = suiteFileCounts(suites);
  for (const platform of PLATFORMS) {
    const seen = new Set<string>();
    for (const entry of quarantine[platform]) {
      problems.push(
        ...entryProblems(platform, entry, seen, exists, suiteCount),
      );
    }
  }
  return problems;
}
