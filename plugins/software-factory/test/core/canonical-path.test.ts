import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalPath } from "../../src/core/fs.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { pinBuildOf } from "../../src/kernel/preflight/pin.js";
import { linkDir } from "../helpers/dir-link.js";

function withLink(fn: (real: string, link: string) => void): void {
  const base = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "factory-canonical-")),
  );
  try {
    const real = path.join(base, "real");
    const link = path.join(base, "link");
    fs.mkdirSync(real);
    linkDir(real, link);
    fn(real, link);
  } finally {
    removeTreeSync(base);
  }
}

describe("canonicalPath", () => {
  it("resolves a symlinked ancestor of a path that does not exist yet", () => {
    withLink((real, link) => {
      expect(canonicalPath(path.join(link, "a", "b"))).toBe(
        path.join(real, "a", "b"),
      );
    });
  });

  it("resolves an existing symlinked directory to its target", () => {
    withLink((real, link) => {
      expect(canonicalPath(link)).toBe(real);
    });
  });
});

describe("pinBuildOf", () => {
  it("recognises a build under a pins root given through a symlink", () => {
    withLink((real, link) => {
      const build = path.join(real, "0123456789ab");
      fs.mkdirSync(build);
      expect(pinBuildOf(build, link)).toBe(build);
    });
  });
});
