import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { scratchProblems } from "../../src/core/os/shell-scratch.js";
import { makeTmp } from "../helpers/tmp.js";

/** A temp dir standing in for a task checkout: only `.git` marks it. */
function checkout(): string {
  const dir = makeTmp("shell-scratch-checkout-");
  fs.writeFileSync(path.join(dir, ".git"), "gitdir: elsewhere\n");
  return dir;
}

describe("scratchProblems", () => {
  it("passes a present writable target outside every checkout", () => {
    const target = makeTmp("shell-scratch-healthy-");
    expect(scratchProblems(target, true, true, "C:\\Users\\op\\Temp")).toEqual(
      [],
    );
  });

  it("refuses a present target owned by a checkout without writing there", () => {
    const root = checkout();
    const target = path.join(root, ".cache", "gate");
    fs.mkdirSync(target, { recursive: true });
    const sentinel = path.join(target, "sibling.txt");
    fs.writeFileSync(sentinel, "sibling scratch\n");
    const before = fs.readdirSync(target).sort();

    const problems = scratchProblems(target, true, true, "C:\\Users\\op\\Temp");

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`resolves to ${target}`);
    expect(problems[0]).toContain(
      `inside the checkout ${fs.realpathSync.native(root)}`,
    );
    expect(problems[0]).toContain("C:\\Users\\op\\Temp");
    expect(fs.readdirSync(target).sort()).toEqual(before);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("sibling scratch\n");
  });

  it("refuses a present target that is not writable, naming target and remedy", () => {
    const target = makeTmp("shell-scratch-unwritable-");
    const problems = scratchProblems(
      target,
      true,
      false,
      "C:\\Users\\op\\Temp",
    );

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("not writable");
    expect(problems[0]).toContain(target);
    expect(problems[0]).toContain("C:\\Users\\op\\Temp");
  });

  it("refuses a present target that is not a directory, naming target and remedy", () => {
    const target = path.join(makeTmp("shell-scratch-file-"), "not-a-dir");
    fs.writeFileSync(target, "taken over\n");

    const problems = scratchProblems(
      target,
      true,
      true,
      "C:\\Users\\op\\Temp",
      false,
    );

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`resolves to ${target}`);
    expect(problems[0]).toContain("not a directory");
    expect(problems[0]).toContain("C:\\Users\\op\\Temp");
    expect(fs.readFileSync(target, "utf8")).toBe("taken over\n");
  });

  it("refuses a missing target without creating it, naming target and remedy", () => {
    const target = path.join(makeTmp("shell-scratch-missing-"), "absent");
    const problems = scratchProblems(
      target,
      false,
      false,
      "C:\\Users\\op\\Temp",
    );

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`resolves to ${target}`);
    expect(problems[0]).toContain("missing");
    expect(problems[0]).toContain("C:\\Users\\op\\Temp");
    expect(fs.existsSync(target)).toBe(false);
  });

  it("refuses an absent target inside a checkout without writing there", () => {
    const target = path.join(checkout(), ".cache", "gate");
    const problems = scratchProblems(target, false, false, "/tmp");

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(target);
    expect(fs.existsSync(target)).toBe(false);
  });

  it("refuses a target the shell could not resolve", () => {
    const problems = scratchProblems(undefined, false, false, "/tmp");

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("did not resolve");
  });
});
