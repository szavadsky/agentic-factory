import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { MANIFEST } from "../../scripts/plugin-manifest.js";
import {
  changelogSection,
  prepareRelease,
} from "../../scripts/release-prepare.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";

const MANIFEST_PATH = `plugins/software-factory/${MANIFEST}`;
const MANIFEST_TEXT = `{
  "$schema": "https://example.test/plugin.schema.json",
  "name": "software-factory",
  "version": "1.0.0",
  "description": "Demo plugin.",
  "author": {
    "name": "Demo"
  }
}
`;

const ORIGINAL_CHANGELOG = [
  "# Changelog",
  "",
  "Intro.",
  "",
  "## 1.0.0 — 2025-01-01",
  "",
  "- Old.",
  "",
].join("\n");

const EXPECTED_CHANGELOG = [
  "# Changelog",
  "",
  "Intro.",
  "",
  "## 2.13.0 — 2026-12-17",
  "",
  "- Added thing",
  "- Existing bullet",
  "- Spaced body",
  "",
  "## 1.0.0 — 2025-01-01",
  "",
  "- Old.",
  "",
].join("\n");

const ROOT_PACKAGE_TEXT = `{
  "name": "demo",
  "version": "1.0.0"
}
`;

const BASE: Record<string, string> = {
  [MANIFEST_PATH]: MANIFEST_TEXT,
  "package.json": ROOT_PACKAGE_TEXT,
  "CHANGELOG.md": ORIGINAL_CHANGELOG,
  "CHANGELOG.unreleased/.gitkeep": "",
};

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    removeTreeSync(root);
  }
});

function makeTree(files: Record<string, string> = {}): string {
  const root = makeTmp("release-prepare-test-");
  roots.push(root);
  for (const [rel, content] of Object.entries({ ...BASE, ...files })) {
    writeTmpFile(root, rel, content);
  }
  return root;
}

function readTreeFile(root: string, rel: string): string {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

describe("prepareRelease", () => {
  it("folds entries sorted by filename and bumps the manifest and root package versions", () => {
    const root = makeTree({
      "CHANGELOG.unreleased/b-second.md": "- Existing bullet\n",
      "CHANGELOG.unreleased/a-first.md": "Added thing\n",
      "CHANGELOG.unreleased/c-multi.md": "  Spaced body  \n",
    });

    const result = prepareRelease(root, "2.13.0", { date: "2026-12-17" });

    expect(result).toEqual({
      version: "2.13.0",
      date: "2026-12-17",
      files: ["a-first.md", "b-second.md", "c-multi.md"],
    });
    expect(readTreeFile(root, "CHANGELOG.md")).toBe(EXPECTED_CHANGELOG);
    const manifest = readTreeFile(root, MANIFEST_PATH);
    expect(manifest).toBe(
      MANIFEST_TEXT.replace('"version": "1.0.0"', '"version": "2.13.0"'),
    );
    expect(readTreeFile(root, "package.json")).toBe(
      ROOT_PACKAGE_TEXT.replace('"version": "1.0.0"', '"version": "2.13.0"'),
    );
    expect(fs.readdirSync(path.join(root, "CHANGELOG.unreleased"))).toEqual([
      ".gitkeep",
    ]);
  });

  it("refuses a version that is not greater than the current one", () => {
    const root = makeTree({
      "CHANGELOG.unreleased/new.md": "- New.\n",
    });

    expect(() => {
      prepareRelease(root, "1.0.0", { date: "2026-12-17" });
    }).toThrow("version 1.0.0 is not greater than current 1.0.0");
    expect(() => {
      prepareRelease(root, "0.9.0", { date: "2026-12-17" });
    }).toThrow("version 0.9.0 is not greater than current 1.0.0");
    expect(readTreeFile(root, "CHANGELOG.md")).toBe(ORIGINAL_CHANGELOG);
    const leftover = path.join(root, "CHANGELOG.unreleased/new.md");
    expect(fs.existsSync(leftover)).toBe(true);
  });

  it("refuses when CHANGELOG.unreleased has no markdown entries", () => {
    const root = makeTree();

    expect(() => {
      prepareRelease(root, "2.0.0", { date: "2026-12-17" });
    }).toThrow("no unreleased changelog entries in CHANGELOG.unreleased/");
    expect(readTreeFile(root, "CHANGELOG.md")).toBe(ORIGINAL_CHANGELOG);
  });

  it("refuses when CHANGELOG.md already has the version section", () => {
    const existing = [
      "# Changelog",
      "",
      "## 2.0.0 — 2026-01-01",
      "",
      "- Already.",
      "",
    ].join("\n");
    const root = makeTree({
      "CHANGELOG.md": existing,
      "CHANGELOG.unreleased/new.md": "- New.\n",
    });

    expect(() => {
      prepareRelease(root, "2.0.0", { date: "2026-12-17" });
    }).toThrow("CHANGELOG.md already has a section for 2.0.0");
    expect(readTreeFile(root, "CHANGELOG.md")).toBe(existing);
  });

  it("rejects a non-semver version", () => {
    const root = makeTree({ "CHANGELOG.unreleased/new.md": "- New.\n" });

    expect(() => {
      prepareRelease(root, "next", { date: "2026-12-17" });
    }).toThrow('invalid version "next": expected semver');
  });
});

describe("changelogSection", () => {
  const text = [
    "# Changelog",
    "",
    "## 3.0.0 — 2026-12-17",
    "",
    "- Newest.",
    "",
    "## 2.0.0",
    "",
    "- Middle one.",
    "- Middle two.",
    "",
    "## 1.0.0 — 2025-01-01",
    "",
    "- Oldest.",
    "",
  ].join("\n");

  it("returns the last section body", () => {
    expect(changelogSection(text, "1.0.0")).toBe("- Oldest.");
  });

  it("returns a middle section body up to the next heading", () => {
    expect(changelogSection(text, "2.0.0")).toBe(
      "- Middle one.\n- Middle two.",
    );
  });

  it("returns undefined for a missing version", () => {
    expect(changelogSection(text, "9.9.9")).toBeUndefined();
    expect(changelogSection(text, "2.0")).toBeUndefined();
  });
});
