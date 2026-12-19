import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { ShellAnchorRequest } from "../../src/core/os/types.js";
import { windowsTempRoot } from "../../src/core/os/windows-scratch.js";
import { windowsOs } from "../../src/core/os/windows.js";
import { makeTmp } from "../helpers/tmp.js";
import { errno, primitives } from "./os-test-helpers.js";

describe("Windows shell scratch", () => {
  /** A driver whose `sh` probe answers the configured `/tmp` target. */
  function probeOs(output: string) {
    return windowsOs(primitives({ exec: () => output }));
  }

  /** A fake MSYS anchor: records spawns; a handle's `alive` flips by test. */
  function fakeAnchor() {
    const requests: ShellAnchorRequest[] = [];
    const handles: { alive: boolean }[] = [];
    return {
      requests,
      handles,
      spawn: (request: ShellAnchorRequest) => {
        requests.push(request);
        const handle = { alive: true };
        handles.push(handle);
        return { isAlive: () => handle.alive };
      },
    };
  }

  it("passes a healthy target outside every checkout and names the user temp", () => {
    const target = makeTmp("win-shell-scratch-");
    const os = probeOs(`${target}\n`);

    expect(os.shellScratchProblems()).toEqual([]);
    expect(os.nativeTempRoot()).toBe(windowsTempRoot());
  });

  it("refuses a present sibling checkout target without writing there", () => {
    const root = makeTmp("win-shell-scratch-sibling-");
    fs.writeFileSync(path.join(root, ".git"), "gitdir: elsewhere\n");
    const target = path.join(root, ".cache", "gate");
    fs.mkdirSync(target, { recursive: true });
    const sentinel = path.join(target, "sibling.txt");
    fs.writeFileSync(sentinel, "sibling scratch\n");
    const before = fs.readdirSync(target).sort();

    const problems = probeOs(`${target}\n`).shellScratchProblems();

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`resolves to ${target}`);
    expect(problems[0]).toContain(
      `inside the checkout ${fs.realpathSync.native(root)}`,
    );
    expect(problems[0]).toContain(windowsTempRoot());
    expect(fs.readdirSync(target).sort()).toEqual(before);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("sibling scratch\n");
  });

  it("refuses a missing target without creating it, naming target and remedy", () => {
    const target = path.join(makeTmp("win-shell-scratch-missing-"), "absent");
    const problems = probeOs(`${target}\n`).shellScratchProblems();

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`resolves to ${target}`);
    expect(problems[0]).toContain("missing");
    expect(problems[0]).toContain(windowsTempRoot());
    expect(fs.existsSync(target)).toBe(false);
  });

  it("refuses a target the shell could not resolve", () => {
    const problems = probeOs("").shellScratchProblems();

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("did not resolve");
  });

  it("reports an unusable shell probe instead of throwing", () => {
    const os = windowsOs(
      primitives({
        exec: () => {
          throw new Error("spawn sh ENOENT");
        },
      }),
    );

    const problems = os.shellScratchProblems();

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("cannot be probed");
    expect(problems[0]).toContain("spawn sh ENOENT");
  });

  it("starts the anchor once and caches a clean verdict", () => {
    const target = makeTmp("win-shell-scratch-anchor-");
    const anchor = fakeAnchor();
    let probes = 0;
    let nowMs = 1_000;
    const os = windowsOs(
      primitives({
        exec: () => {
          probes += 1;
          return `${target}\n`;
        },
        spawnShellAnchor: anchor.spawn,
        now: () => nowMs,
      }),
    );
    expect(os.shellScratchProblems()).toEqual([]);
    nowMs += 3_600_000;
    expect(os.shellScratchProblems()).toEqual([]);
    expect(os.shellScratchProblems()).toEqual([]);
    expect(anchor.requests).toHaveLength(1);
    expect(probes).toBe(1);
    const [request] = anchor.requests;
    expect(request?.executable).toBe("sh");
    expect(request?.args).toEqual(["-c", "read _"]);
    expect(request?.env.TMP).toBe(windowsTempRoot());
    expect(request?.env.TEMP).toBe(windowsTempRoot());
    expect(request?.env.TMPDIR).toBeUndefined();
    expect("TMPDIR" in (request?.env ?? {})).toBe(false);
  });

  it("restarts a dead anchor and re-probes on the next call", () => {
    const target = makeTmp("win-shell-scratch-restart-");
    const anchor = fakeAnchor();
    let probes = 0;
    const os = windowsOs(
      primitives({
        exec: () => {
          probes += 1;
          return `${target}\n`;
        },
        spawnShellAnchor: anchor.spawn,
      }),
    );
    expect(os.shellScratchProblems()).toEqual([]);
    const first = anchor.handles[0];
    if (first === undefined) throw new Error("anchor was not started");
    first.alive = false;
    expect(os.shellScratchProblems()).toEqual([]);
    expect(anchor.requests).toHaveLength(2);
    expect(probes).toBe(2);
    expect(os.shellScratchProblems()).toEqual([]);
    expect(anchor.requests).toHaveLength(2);
    expect(probes).toBe(2);
  });

  it("refuses a healthy target removed under a live anchor, without recreating it", () => {
    const target = makeTmp("win-shell-scratch-removed-");
    const anchor = fakeAnchor();
    let probes = 0;
    const os = windowsOs(
      primitives({
        exec: () => {
          probes += 1;
          return `${target}\n`;
        },
        spawnShellAnchor: anchor.spawn,
      }),
    );
    expect(os.shellScratchProblems()).toEqual([]);
    expect(os.shellScratchProblems()).toEqual([]);
    expect(probes).toBe(1);
    expect(anchor.requests).toHaveLength(1);
    fs.rmSync(target, { recursive: true, force: true });
    const problems = os.shellScratchProblems();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`resolves to ${target}`);
    expect(problems[0]).toContain("missing");
    expect(problems[0]).toContain(windowsTempRoot());
    expect(fs.existsSync(target)).toBe(false);
  });

  it("refuses a healthy target taken over by a checkout under a live anchor, without writing there", () => {
    const root = makeTmp("win-shell-scratch-takeover-");
    const target = path.join(root, "scratch");
    fs.mkdirSync(target);
    const sentinel = path.join(target, "sibling.txt");
    fs.writeFileSync(sentinel, "sibling scratch\n");
    const os = windowsOs(
      primitives({
        exec: () => `${target}\n`,
        spawnShellAnchor: fakeAnchor().spawn,
      }),
    );
    expect(os.shellScratchProblems()).toEqual([]);
    fs.writeFileSync(path.join(root, ".git"), "gitdir: elsewhere\n");
    const before = fs.readdirSync(target).sort();
    const problems = os.shellScratchProblems();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`resolves to ${target}`);
    expect(problems[0]).toContain(
      `inside the checkout ${fs.realpathSync.native(root)}`,
    );
    expect(problems[0]).toContain(windowsTempRoot());
    expect(fs.readdirSync(target).sort()).toEqual(before);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("sibling scratch\n");
  });

  it("refuses a healthy target replaced by a junction into a checkout subdirectory, without writing there", () => {
    const checkout = makeTmp("win-shell-scratch-junction-checkout-");
    fs.writeFileSync(path.join(checkout, ".git"), "gitdir: elsewhere\n");
    const subdir = path.join(checkout, "nested", "scratch");
    fs.mkdirSync(subdir, { recursive: true });
    const sentinel = path.join(subdir, "sibling.txt");
    fs.writeFileSync(sentinel, "sibling scratch\n");
    const target = makeTmp("win-shell-scratch-junction-");
    const os = windowsOs(
      primitives({
        exec: () => `${target}\n`,
        spawnShellAnchor: fakeAnchor().spawn,
      }),
    );
    expect(os.shellScratchProblems()).toEqual([]);
    fs.rmSync(target, { recursive: true, force: true });
    fs.symlinkSync(subdir, target, "junction");
    const before = fs.readdirSync(subdir).sort();
    const problems = os.shellScratchProblems();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`resolves to ${target}`);
    expect(problems[0]).toContain(
      `inside the checkout ${fs.realpathSync.native(checkout)}`,
    );
    expect(problems[0]).toContain(windowsTempRoot());
    expect(fs.readdirSync(subdir).sort()).toEqual(before);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("sibling scratch\n");
    // Unlink the junction itself so file-end temp cleanup never recurses
    // through it into the checkout subdirectory.
    fs.rmSync(target, { force: true });
  });

  it("refuses a healthy target replaced by a file under a live anchor, without writing there", () => {
    const target = makeTmp("win-shell-scratch-file-");
    const os = windowsOs(
      primitives({
        exec: () => `${target}\n`,
        spawnShellAnchor: fakeAnchor().spawn,
      }),
    );
    expect(os.shellScratchProblems()).toEqual([]);
    fs.rmSync(target, { recursive: true, force: true });
    fs.writeFileSync(target, "taken over\n");
    const problems = os.shellScratchProblems();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`resolves to ${target}`);
    expect(problems[0]).toContain("not a directory");
    expect(problems[0]).toContain(windowsTempRoot());
    expect(fs.readFileSync(target, "utf8")).toBe("taken over\n");
  });

  it("caches problems for 60 s, then re-probes when healed", () => {
    const missing = path.join(makeTmp("win-shell-scratch-heal-"), "absent");
    const healthy = makeTmp("win-shell-scratch-healed-");
    let target = missing;
    let probes = 0;
    let nowMs = 0;
    const os = windowsOs(
      primitives({
        exec: () => {
          probes += 1;
          return `${target}\n`;
        },
        spawnShellAnchor: fakeAnchor().spawn,
        now: () => nowMs,
      }),
    );
    const problems = os.shellScratchProblems();
    expect(problems).toHaveLength(1);
    nowMs = 59_999;
    expect(os.shellScratchProblems()).toEqual(problems);
    expect(probes).toBe(1);
    target = healthy;
    nowMs = 60_000;
    expect(os.shellScratchProblems()).toEqual([]);
    expect(probes).toBe(2);
  });

  it("names the prior MSYS pin despite the anchor", () => {
    const missing = path.join(makeTmp("win-shell-scratch-pinned-"), "absent");
    const anchor = fakeAnchor();
    const os = windowsOs(
      primitives({
        exec: () => `${missing}\n`,
        spawnShellAnchor: anchor.spawn,
      }),
    );
    const [problem] = os.shellScratchProblems();
    expect(problem).toContain("missing");
    expect(problem).toContain(windowsTempRoot());
    expect(problem).toContain(
      "pinned by an MSYS process started before the factory",
    );
    expect(problem).toContain("ending all Git-for-Windows sh/bash processes");
    expect(problem).toContain("restarting the factory after they exit");
    expect(anchor.requests).toHaveLength(1);
  });

  it("retries a timed-out probe once with a 30 s timeout", () => {
    const target = makeTmp("win-shell-scratch-timeout-");
    const timeouts: (number | undefined)[] = [];
    let attempts = 0;
    const os = windowsOs(
      primitives({
        exec: (_executable, _args, options) => {
          attempts += 1;
          timeouts.push(options?.timeoutMs);
          if (attempts === 1) throw errno("ETIMEDOUT");
          return `${target}\n`;
        },
        spawnShellAnchor: fakeAnchor().spawn,
      }),
    );
    expect(os.shellScratchProblems()).toEqual([]);
    expect(attempts).toBe(2);
    expect(timeouts).toEqual([30_000, 30_000]);
  });

  it("reports a probe that times out twice", () => {
    let attempts = 0;
    const os = windowsOs(
      primitives({
        exec: () => {
          attempts += 1;
          throw errno("ETIMEDOUT");
        },
        spawnShellAnchor: fakeAnchor().spawn,
      }),
    );
    const problems = os.shellScratchProblems();
    expect(attempts).toBe(2);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("cannot be probed");
    expect(problems[0]).toContain("ETIMEDOUT");
  });
});
