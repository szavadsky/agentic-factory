import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { tailLines } from "../../src/dashboard/tail.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";

function transcript(lines: string[]): string {
  return `${lines.join("\n")}\n`;
}

describe("transcript tail reader", () => {
  it("returns the last complete lines oldest first with offset metadata", () => {
    const dir = makeTmp("tail-basic-");
    const file = path.join(dir, "s.ndjson");
    writeTmpFile(dir, "s.ndjson", transcript(["one", "two", "three", "four"]));
    const tail = tailLines(file, { lines: 2 });
    expect(tail.lines).toEqual(["three", "four"]);
    expect(tail.hasMoreBefore).toBe(true);
    expect(tail.startOffset).toBe(Buffer.byteLength("one\ntwo\n", "utf8"));
    expect(tail.fileBytes).toBe(fs.statSync(file).size);
  });

  it("returns every complete line when fewer exist than requested", () => {
    const dir = makeTmp("tail-short-");
    writeTmpFile(dir, "s.ndjson", transcript(["only", "two"]));
    const tail = tailLines(path.join(dir, "s.ndjson"), { lines: 10 });
    expect(tail.lines).toEqual(["only", "two"]);
    expect(tail.hasMoreBefore).toBe(false);
    expect(tail.startOffset).toBe(0);
  });

  it("grows the read window past a fixed 64 KiB tail to find N lines", () => {
    const dir = makeTmp("tail-grow-");
    const padding = "p".repeat(1_000_000);
    const bigLine = "x".repeat(150_000);
    const lines = [
      padding,
      bigLine,
      "third",
      "fourth",
      "fifth",
      "sixth",
      "seventh",
    ];
    writeTmpFile(dir, "s.ndjson", transcript(lines));
    const file = path.join(dir, "s.ndjson");
    const tail = tailLines(file, { lines: 6 });
    expect(tail.lines).toEqual([
      bigLine,
      "third",
      "fourth",
      "fifth",
      "sixth",
      "seventh",
    ]);
    expect(tail.bytesRead).toBeGreaterThan(64 * 1024);
    expect(tail.bytesRead).toBeLessThan(fs.statSync(file).size);
    expect(tail.hasMoreBefore).toBe(true);
    expect(tail.startOffset).toBe(Buffer.byteLength(`${padding}\n`, "utf8"));
  });

  it("reads backward in growing chunks from a small initial chunk", () => {
    const dir = makeTmp("tail-chunks-");
    const lines = Array.from(
      { length: 40 },
      (_, index) => `line-${index}-${"y".repeat(4096)}`,
    );
    writeTmpFile(dir, "s.ndjson", transcript(lines));
    const tail = tailLines(path.join(dir, "s.ndjson"), {
      lines: 20,
      initialChunkBytes: 1024,
    });
    expect(tail.lines).toEqual(lines.slice(-20));
    // 20 lines are ~82 KiB; a non-growing 1 KiB read could never reach them.
    expect(tail.bytesRead).toBeGreaterThan(40 * 1024);
    expect(tail.bytesRead).toBeLessThan(
      fs.statSync(path.join(dir, "s.ndjson")).size,
    );
  });

  it("never returns a trailing partial line from an active write", () => {
    const dir = makeTmp("tail-partial-");
    writeTmpFile(dir, "s.ndjson", "alpha\nbeta\npartial-frame");
    const file = path.join(dir, "s.ndjson");
    const before = tailLines(file, { lines: 1 });
    expect(before.lines).toEqual(["beta"]);
    expect(before.hasMoreBefore).toBe(true);

    fs.appendFileSync(file, "-done\n", "utf8");
    const after = tailLines(file, { lines: 2 });
    expect(after.lines).toEqual(["beta", "partial-frame-done"]);
  });

  it("handles empty files, unterminated single lines and huge final frames", () => {
    const dir = makeTmp("tail-edge-");
    const empty = path.join(dir, "empty.ndjson");
    writeTmpFile(dir, "empty.ndjson", "");
    expect(tailLines(empty, { lines: 5 })).toMatchObject({
      lines: [],
      fileBytes: 0,
      hasMoreBefore: false,
    });

    const unterminated = path.join(dir, "unterminated.ndjson");
    writeTmpFile(dir, "unterminated.ndjson", "alpha\nno-newline");
    expect(tailLines(unterminated, { lines: 5 }).lines).toEqual(["alpha"]);

    const big = "z".repeat(300_000);
    const huge = path.join(dir, "huge.ndjson");
    writeTmpFile(dir, "huge.ndjson", `${big}\n`);
    const tail = tailLines(huge, { lines: 1 });
    expect(tail.lines).toEqual([big]);
    expect(tail.fileBytes).toBe(300_001);
  });

  it("rejects invalid line counts and missing files loudly", () => {
    const dir = makeTmp("tail-errors-");
    writeTmpFile(dir, "s.ndjson", "a\n");
    expect(() => tailLines(path.join(dir, "s.ndjson"), { lines: 0 })).toThrow(
      /positive integer/,
    );
    expect(() =>
      tailLines(path.join(dir, "missing.ndjson"), { lines: 1 }),
    ).toThrow(/ENOENT/);
  });
});
