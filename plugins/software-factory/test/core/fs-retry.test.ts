import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { makeTmp } from "../helpers/tmp.js";

const posixOnly = process.platform === "win32" ? it.skip : it;

describe("shared tree removal", () => {
  posixOnly(
    "gives up at its bound and leaves a read-only directory protected",
    () => {
      const dir = path.join(makeTmp("fs-retry-"), "kept");
      fs.mkdirSync(dir);
      fs.chmodSync(dir, 0o555);
      const busy = Object.assign(new Error("busy"), { code: "ENOTEMPTY" });
      const rm = spyOn(fs, "rmSync").mockImplementation(() => {
        throw busy;
      });
      try {
        expect(() => removeTreeSync(dir, 3)).toThrow("busy");
        expect(rm.mock.calls.length).toBe(3);
        expect(fs.statSync(dir).mode & 0o777).toBe(0o555);
      } finally {
        rm.mockRestore();
        fs.chmodSync(dir, 0o755);
      }
    },
  );
});
