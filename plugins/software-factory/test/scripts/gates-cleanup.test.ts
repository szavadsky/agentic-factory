import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { evictStaleTmp, sweepStaleTmpRoots } from "../../scripts/stale-tmp.js";
import { hostOs } from "../../src/core/os/index.js";
import {
  SCRATCH_OWNER_FILE,
  scratchVerdict,
  stampScratchOwner,
  type ScratchLiveness,
  type ScratchOwner,
} from "../../src/core/scratch-owner.js";
import { makeTmp } from "../helpers/tmp.js";

const HOUR_MS = 60 * 60 * 1000;

let root: string;

beforeEach(() => {
  root = makeTmp("gates-evict-test-");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** What the planted dir's ownership stamp says: an owner, raw content, or none. */
type PlantOwner = ScratchOwner | "none" | { raw: string };

/** Plants a directory with an explicit mtime `ageMs` in the past. */
function plantAged(
  name: string,
  ageMs: number,
  owner: PlantOwner = "none",
): string {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, "nested"), { recursive: true });
  fs.writeFileSync(path.join(dir, "nested", "file"), "x");
  if (owner === "none") {
    // No stamp: the dir makes no factory-ownership claim.
  } else if ("raw" in owner) {
    fs.writeFileSync(path.join(dir, SCRATCH_OWNER_FILE), owner.raw);
  } else {
    fs.writeFileSync(path.join(dir, SCRATCH_OWNER_FILE), JSON.stringify(owner));
  }
  const stamp = new Date(Date.now() - ageMs);
  fs.utimesSync(dir, stamp, stamp);
  return dir;
}

function plant(name: string, ageHours: number, owner?: PlantOwner): string {
  return plantAged(name, ageHours * HOUR_MS, owner);
}

/** Re-ages a planted dir after its stamp (or test stamp) refreshed its mtime. */
function reAge(dir: string, ageMs: number): void {
  const stamp = new Date(Date.now() - ageMs);
  fs.utimesSync(dir, stamp, stamp);
}

/** An owner no fake liveness below reports alive. */
const DEAD_OWNER: ScratchOwner = { pid: 424_242, start: "dead-token" };

/** Liveness over an explicit pid → start-token table; unlisted pids are dead. */
function fakeLiveness(
  table: ReadonlyMap<number, string | undefined>,
): ScratchLiveness {
  return {
    isProcessAlive: (pid) => table.has(pid),
    processStartTime: (pid) => table.get(pid),
  };
}

const DEAD = fakeLiveness(new Map());

/** Captures console.error lines until the returned restore runs. */
function captureErrors(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const errorSpy = spyOn(console, "error").mockImplementation((...parts) => {
    lines.push(parts.map(String).join(" "));
  });
  return { lines, restore: () => errorSpy.mockRestore() };
}

describe("gates evictStaleTmp", () => {
  it("removes owned abandoned factory-* dirs older than the age, keeps younger ones", () => {
    const staleGates = plant("factory-gates.stale", 7, DEAD_OWNER);
    const staleRepo = plant("factory-test-repo-stale", 7, DEAD_OWNER);
    const staleTests = plant("factory-tests-stale", 7, DEAD_OWNER);
    const freshGates = plant("factory-gates.fresh", 1, DEAD_OWNER);

    evictStaleTmp(root, 360, "", DEAD);

    expect(fs.existsSync(staleGates)).toBe(false);
    expect(fs.existsSync(staleRepo)).toBe(false);
    expect(fs.existsSync(staleTests)).toBe(false);
    expect(fs.existsSync(freshGates)).toBe(true);
  });

  it("leaves old unstamped dirs and files, but removes stamped abandoned acpx-stub dirs", () => {
    const foreignDir = plant("someone-else", 48);
    const stubOld = plant("acpx-stub-old", 48, DEAD_OWNER);
    const foreignFile = path.join(root, "factory-file");
    fs.writeFileSync(foreignFile, "x");
    const stamp = new Date(Date.now() - 48 * HOUR_MS);
    fs.utimesSync(foreignFile, stamp, stamp);

    evictStaleTmp(root, 360, "", DEAD);

    expect(fs.existsSync(foreignDir)).toBe(true);
    expect(fs.existsSync(stubOld)).toBe(false);
    expect(fs.existsSync(foreignFile)).toBe(true);
  });

  it("spares an old factory-looking dir that carries no ownership stamp", () => {
    const foreign = plant("factory-gates.foreign", 48);
    const { lines, restore } = captureErrors();
    try {
      evictStaleTmp(root, 360, "", DEAD);
    } finally {
      restore();
    }

    expect(fs.existsSync(foreign)).toBe(true);
    expect(lines).toEqual([]);
  });

  it("spares the named current run dir even when its mtime is old", () => {
    const current = plant("factory-gates.current", 48, DEAD_OWNER);
    const other = plant("factory-gates.other", 48, DEAD_OWNER);

    evictStaleTmp(root, 360, "factory-gates.current", DEAD);

    expect(fs.existsSync(current)).toBe(true);
    expect(fs.existsSync(other)).toBe(false);
  });

  it("honors the age parameter", () => {
    const threeHours = plant("factory-gates.three", 3, DEAD_OWNER);

    evictStaleTmp(root, 360, "", DEAD);
    expect(fs.existsSync(threeHours)).toBe(true);

    evictStaleTmp(root, 120, "", DEAD);
    expect(fs.existsSync(threeHours)).toBe(false);
  });
});

describe("gates evictStaleTmp thresholds", () => {
  it("removes a dir one second past the age and keeps one a second short", () => {
    const threshold = 360 * 60 * 1000;
    const justOver = plantAged(
      "factory-gates.over",
      threshold + 1000,
      DEAD_OWNER,
    );
    const justUnder = plantAged(
      "factory-gates.under",
      threshold - 1000,
      DEAD_OWNER,
    );

    evictStaleTmp(root, 360, "", DEAD);

    expect(fs.existsSync(justOver)).toBe(false);
    expect(fs.existsSync(justUnder)).toBe(true);
  });

  it("keeps a fresh run dir intact while removing a stale one", () => {
    const fresh = plant("factory-gates.fresh", 1, DEAD_OWNER);
    const stale = plant("factory-gates.stale", 7, DEAD_OWNER);

    evictStaleTmp(root, 360, "", DEAD);

    expect(fs.existsSync(path.join(fresh, "nested", "file"))).toBe(true);
    expect(fs.existsSync(stale)).toBe(false);
  });
});

describe("gates evictStaleTmp ownership", () => {
  it("spares an old dir whose stamped owner is still the live process", () => {
    const active = plant("factory-gates.active", 48, {
      pid: 7,
      start: "owner-token",
    });
    const liveness = fakeLiveness(new Map([[7, "owner-token"]]));

    evictStaleTmp(root, 360, "", liveness);

    expect(fs.existsSync(active)).toBe(true);
  });

  it("spares a stamped non-factory acpx-stub dir whose owner is still alive", () => {
    const activeStub = plant("acpx-stub-active", 48, {
      pid: 7,
      start: "owner-token",
    });
    const liveness = fakeLiveness(new Map([[7, "owner-token"]]));

    evictStaleTmp(root, 360, "", liveness);

    expect(fs.existsSync(activeStub)).toBe(true);
  });

  it("reclaims an old dir whose stamped pid now belongs to a reuser", () => {
    const reused = plant("factory-gates.reused", 48, {
      pid: 7,
      start: "owner-token",
    });
    const liveness = fakeLiveness(new Map([[7, "reuser-token"]]));

    evictStaleTmp(root, 360, "", liveness);

    expect(fs.existsSync(reused)).toBe(false);
  });

  it("spares with a diagnostic a live owner that recorded no start token", () => {
    const unproven = plant("factory-gates.unproven", 48, { pid: 7 });
    const liveness = fakeLiveness(new Map([[7, "live-token"]]));
    const { lines, restore } = captureErrors();
    try {
      evictStaleTmp(root, 360, "", liveness);
    } finally {
      restore();
    }

    expect(fs.existsSync(unproven)).toBe(true);
    expect(lines.join("\n")).toContain(unproven);
    expect(lines.join("\n")).toContain("no start token");
  });

  it("spares with a diagnostic a live owner whose token the host cannot report", () => {
    const unproven = plant("factory-gates.unreportable", 48, {
      pid: 7,
      start: "owner-token",
    });
    const liveness = fakeLiveness(new Map([[7, undefined]]));
    const { lines, restore } = captureErrors();
    try {
      evictStaleTmp(root, 360, "", liveness);
    } finally {
      restore();
    }

    expect(fs.existsSync(unproven)).toBe(true);
    expect(lines.join("\n")).toContain(unproven);
    expect(lines.join("\n")).toContain("no start token");
  });

  it("spares with a diagnostic a dir whose ownership stamp is corrupt", () => {
    const corrupt = plant("factory-gates.corrupt", 48, { raw: "{not json" });
    const { lines, restore } = captureErrors();
    try {
      evictStaleTmp(root, 360, "", DEAD);
    } finally {
      restore();
    }

    expect(fs.existsSync(corrupt)).toBe(true);
    expect(lines.join("\n")).toContain(corrupt);
    expect(lines.join("\n")).toContain("uncertain");
  });

  it("spares with a diagnostic a stamp that names no valid owner pid", () => {
    const invalid = plant("factory-gates.invalid", 48, {
      raw: JSON.stringify({ pid: "seven" }),
    });
    const { lines, restore } = captureErrors();
    try {
      evictStaleTmp(root, 360, "", DEAD);
    } finally {
      restore();
    }

    expect(fs.existsSync(invalid)).toBe(true);
    expect(lines.join("\n")).toContain(invalid);
    expect(lines.join("\n")).toContain("uncertain");
  });

  it("spares a dir stamped by this process (the stamp round-trips the live-owner verdict)", () => {
    const mine = plant("factory-gates.mine", 48);
    stampScratchOwner(mine);
    reAge(mine, 48 * HOUR_MS);

    evictStaleTmp(root, 360);

    expect(fs.existsSync(mine)).toBe(true);
  });

  it("makeTmp dirs carry this process's stamp and verdict active", () => {
    const dir = makeTmp("gates-evict-test-mine-");
    try {
      const stamped = JSON.parse(
        fs.readFileSync(path.join(dir, SCRATCH_OWNER_FILE), "utf8"),
      ) as ScratchOwner;
      expect(stamped.pid).toBe(process.pid);
      expect(scratchVerdict(dir)).toEqual({ verdict: "active" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("gates direct run scratch ownership", () => {
  it("spares foreign, active and uncertain dirs and reclaims owned stale scratch under TMPDIR", () => {
    const foreign = plant("factory-gates.foreign", 48);
    const active = plant("factory-tests-active", 48);
    stampScratchOwner(active);
    reAge(active, 48 * HOUR_MS);
    const uncertain = plant("factory-gates.uncertain", 48, {
      raw: "{not json",
    });
    const exited = spawnSync(process.execPath, ["-e", ""]);
    expect(exited.pid).toBeGreaterThan(1);
    const abandoned = plant("factory-gates.abandoned", 48, {
      pid: exited.pid as number,
      start: "dead-token",
    });
    const abandonedStub = plant("acpx-stub-abandoned", 48, {
      pid: exited.pid as number,
      start: "dead-token",
    });

    const pkg = path.join(root, "pkg");
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(
      path.join(pkg, "package.json"),
      JSON.stringify({ name: "mini", scripts: { lint: "true" } }),
    );
    const gatesScript = path.resolve(import.meta.dir, "../../scripts/gates.ts");
    const run = spawnSync(process.execPath, [gatesScript, pkg, "lint"], {
      encoding: "utf8",
      timeout: 120_000,
      cwd: root,
      env: { ...process.env, TMPDIR: root },
    });

    expect(fs.existsSync(abandoned)).toBe(false);
    expect(fs.existsSync(abandonedStub)).toBe(false);
    expect(fs.existsSync(foreign)).toBe(true);
    expect(fs.existsSync(active)).toBe(true);
    expect(fs.existsSync(uncertain)).toBe(true);
    expect(run.stderr).toContain(uncertain);
    expect(run.stderr).toContain("uncertain");
  });
});

describe("tests runner scratch reclamation", () => {
  it("reclaims an aged dead-stamped abandoned-scratch dir under its temp root and passes the fixture", () => {
    const exited = spawnSync(process.execPath, ["-e", ""]);
    expect(exited.pid).toBeGreaterThan(1);
    const abandoned = plant("abandoned-scratch", 48, {
      pid: exited.pid as number,
      start: "dead-token",
    });

    fs.writeFileSync(
      path.join(root, "fixture.test.ts"),
      'import { expect, it } from "bun:test";\nit("passes", () => expect(1).toBe(1));\n',
    );

    const runTestsScript = path.resolve(
      import.meta.dir,
      "../../scripts/run-tests.ts",
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TMPDIR: root,
      TMP: root,
      TEMP: root,
    };
    // Gate-report env vars set by a wrapping gates run must not leak
    // into the child runner: its report would go to the outer sink.
    delete env.FACTORY_JUNIT_PATH;
    delete env.FACTORY_FLAKE_PATH;
    delete env.FACTORY_GATE_CPUS;
    delete env.FACTORY_SUITE_TIMEOUT_SEC;
    const run = spawnSync(
      process.execPath,
      [runTestsScript, "fixture.test.ts"],
      {
        encoding: "utf8",
        timeout: 60_000,
        cwd: root,
        env,
      },
    );

    expect(run.status).toBe(0);
    expect(fs.existsSync(abandoned)).toBe(false);
  });
});

describe("sweepStaleTmpRoots", () => {
  it("sweeps primary and distinct extra roots, keeps keep only on primary, and skips missing extras", () => {
    const primary = path.join(root, "primary");
    const extra = path.join(root, "extra");
    const missing = path.join(root, "missing");
    fs.mkdirSync(primary, { recursive: true });
    fs.mkdirSync(extra, { recursive: true });
    const exited = spawnSync(process.execPath, ["-e", ""]);
    const owner: ScratchOwner = {
      pid: exited.pid as number,
      start: "dead-token",
    };
    const plantIn = (base: string, name: string): string => {
      const dir = path.join(base, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, SCRATCH_OWNER_FILE),
        JSON.stringify(owner),
      );
      const stamp = new Date(Date.now() - 48 * HOUR_MS);
      fs.utimesSync(dir, stamp, stamp);
      return dir;
    };
    const kept = plantIn(primary, "keep-me");
    const primaryOld = plantIn(primary, "old-primary");
    const extraOld = plantIn(extra, "old-extra");
    const extraSameName = plantIn(extra, "keep-me");
    const { lines, restore } = captureErrors();
    try {
      sweepStaleTmpRoots(
        primary,
        [primary, extra, missing, undefined],
        360,
        "keep-me",
      );
    } finally {
      restore();
    }

    expect(fs.existsSync(kept)).toBe(true);
    expect(fs.existsSync(primaryOld)).toBe(false);
    expect(fs.existsSync(extraOld)).toBe(false);
    expect(fs.existsSync(extraSameName)).toBe(false);
    expect(lines).toEqual([]);
  });
});

describe("gates native temp root sweep", () => {
  it("sweeps an abandoned stamped dir under nativeTempRoot when TMPDIR points at a gate dir", () => {
    const nativeRoot = hostOs().nativeTempRoot();
    fs.mkdirSync(nativeRoot, { recursive: true });
    const exited = spawnSync(process.execPath, ["-e", ""]);
    expect(exited.pid).toBeGreaterThan(1);
    const abandoned = path.join(
      nativeRoot,
      `factory-gates.native-sweep-${process.pid}-${Date.now()}`,
    );
    fs.mkdirSync(abandoned, { recursive: true });
    try {
      fs.writeFileSync(
        path.join(abandoned, SCRATCH_OWNER_FILE),
        JSON.stringify({ pid: exited.pid as number, start: "dead-token" }),
      );
      const stamp = new Date(Date.now() - 48 * HOUR_MS);
      fs.utimesSync(abandoned, stamp, stamp);

      const gateTmp = path.join(root, ".cache", "gate");
      fs.mkdirSync(gateTmp, { recursive: true });
      const pkg = path.join(root, "pkg");
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(
        path.join(pkg, "package.json"),
        JSON.stringify({ name: "mini", scripts: { lint: "true" } }),
      );
      const gatesScript = path.resolve(
        import.meta.dir,
        "../../scripts/gates.ts",
      );
      spawnSync(process.execPath, [gatesScript, pkg, "lint"], {
        encoding: "utf8",
        timeout: 120_000,
        cwd: root,
        env: { ...process.env, TMPDIR: gateTmp },
      });

      expect(fs.existsSync(abandoned)).toBe(false);
    } finally {
      fs.rmSync(abandoned, { recursive: true, force: true });
    }
  });
});
