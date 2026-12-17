import { describe, expect, it, spyOn } from "bun:test";
import { hostOs } from "../../src/core/os/index.js";
import type { OsProcess } from "../../src/core/os/types.js";
import { currentLaunchId, newSeamId } from "../../src/core/seam-marker.js";
import {
  captureSeamTree,
  endSeam,
  reapGateProcesses,
  reapLaunchProcesses,
  SeamCleanupUnresolvedError,
  trackSeamGroup,
} from "../../src/core/seam-processes.js";
import { LaunchTakeoverUnresolvedError } from "../../src/core/seam-registry.js";
import type { CapturedGroup, SeamRoot } from "../../src/core/types.js";
import { makeTmp } from "../helpers/tmp.js";

function proc(
  pid: number,
  ppid: number,
  startedAt?: number,
  pgid: number = pid,
): OsProcess {
  return startedAt === undefined
    ? { pid, ppid, pgid }
    : { pid, ppid, pgid, startedAt };
}

const ROOT: SeamRoot = { pid: 100, spawnedAt: 1000, endedAt: 2000 };

interface TableFixture {
  readonly signals: Array<[number, NodeJS.Signals]>;
  readonly table: OsProcess[];
  onKill: ((pgid: number, signal: NodeJS.Signals) => void) | undefined;
  set(next: OsProcess[]): void;
  restore(): void;
}

function tableFixture(initial: OsProcess[]): TableFixture {
  let table = initial;
  const signals: Array<[number, NodeJS.Signals]> = [];
  const processes = spyOn(hostOs(), "processes").mockImplementation(
    () => table,
  );
  const fixture: TableFixture = {
    signals,
    get table() {
      return table;
    },
    onKill: undefined,
    set(next) {
      table = next;
    },
    restore() {
      processes.mockRestore();
      killSpy.mockRestore();
      aliveSpy.mockRestore();
    },
  };
  const killSpy = spyOn(hostOs(), "killGroup").mockImplementation(
    (pgid, signal) => {
      signals.push([pgid, signal]);
      fixture.onKill?.(pgid, signal);
    },
  );
  const aliveSpy = spyOn(hostOs(), "isGroupAlive").mockImplementation((pgid) =>
    table.some((item) => item.pgid === pgid),
  );
  return fixture;
}

function groupProof(pgid: number, startedAt: number): CapturedGroup {
  return { pgid, identity: { pid: pgid, startedAt } };
}

describe("seam signal proof", () => {
  it("spares a captured replacement born during grace and its children", async () => {
    const fixture = tableFixture([proc(100, 1, 1200)]);
    fixture.onKill = (_pgid, signal) => {
      if (signal === "SIGTERM") {
        fixture.set([proc(100, 1, 1500), proc(101, 100, 1600)]);
      }
    };
    try {
      await endSeam({
        seamId: newSeamId(),
        pid: 100,
        roots: [ROOT],
        captured: [groupProof(100, 1200)],
        abnormal: true,
      });
      expect(fixture.signals).toEqual([[100, "SIGTERM"]]);
      expect(fixture.table.map((item) => item.pid)).toEqual([100, 101]);
    } finally {
      fixture.restore();
    }
  }, 15_000);

  it("spares a replacement inside the original root window and its children", async () => {
    const fixture = tableFixture([proc(100, 1, 1500), proc(101, 100, 1600)]);
    try {
      await endSeam({
        seamId: newSeamId(),
        pid: 100,
        roots: [ROOT],
        captured: [groupProof(100, 1100)],
        abnormal: true,
      });
      expect(fixture.signals).toEqual([]);
      expect(fixture.table.map((item) => item.pid)).toEqual([100, 101]);
    } finally {
      fixture.restore();
    }
  }, 15_000);

  it("reproves before TERM at removal: a replacement after selection is spared", async () => {
    const dir = makeTmp("seam-proof-removal-term-");
    const seamId = newSeamId();
    const release = trackSeamGroup(dir, 500, seamId);
    let reads = 0;
    const processes = spyOn(hostOs(), "processes").mockImplementation(() => {
      reads += 1;
      return reads === 1
        ? [proc(500, 1, 1000, 500)]
        : [proc(500, 1, 1500, 500)];
    });
    const killGroup = spyOn(hostOs(), "killGroup");
    const isGroupAlive = spyOn(hostOs(), "isGroupAlive").mockReturnValue(true);
    try {
      await reapGateProcesses(dir);
      expect(killGroup.mock.calls).toEqual([]);
    } finally {
      processes.mockRestore();
      killGroup.mockRestore();
      isGroupAlive.mockRestore();
      release();
    }
  }, 15_000);

  it("spares a replacement born during grace at removal", async () => {
    const dir = makeTmp("seam-proof-removal-grace-");
    const seamId = newSeamId();
    const release = trackSeamGroup(dir, 700, seamId);
    const fixture = tableFixture([proc(700, 1, 1000, 700)]);
    fixture.onKill = (_pgid, signal) => {
      if (signal === "SIGTERM") fixture.set([proc(700, 1, 1500, 700)]);
    };
    try {
      await reapGateProcesses(dir);
      expect(fixture.signals).toEqual([[700, "SIGTERM"]]);
      expect(fixture.table.map((item) => item.pid)).toEqual([700]);
    } finally {
      fixture.restore();
      release();
    }
  }, 15_000);

  it("spares a replacement born during grace at takeover", async () => {
    const launchId = currentLaunchId();
    const marked = {
      ...proc(800, 1, 1000, 800),
      seam: `${launchId}:${newSeamId()}`,
    };
    const fixture = tableFixture([marked]);
    fixture.onKill = (_pgid, signal) => {
      if (signal === "SIGTERM") fixture.set([proc(800, 1, 1500, 800)]);
    };
    try {
      await reapLaunchProcesses(launchId);
      expect(fixture.signals).toEqual([[800, "SIGTERM"]]);
      expect(fixture.table.map((item) => item.pid)).toEqual([800]);
    } finally {
      fixture.restore();
    }
  }, 15_000);

  it("SIGKILLs a stubborn group only while its identity still holds", async () => {
    const fixture = tableFixture([proc(900, 1, 1000, 900)]);
    fixture.onKill = (_pgid, signal) => {
      if (signal === "SIGKILL") fixture.set([]);
    };
    try {
      await endSeam({
        seamId: newSeamId(),
        pid: 900,
        roots: [],
        captured: [groupProof(900, 1000)],
        abnormal: true,
      });
      expect(fixture.signals).toEqual([
        [900, "SIGTERM"],
        [900, "SIGKILL"],
      ]);
    } finally {
      fixture.restore();
    }
  }, 15_000);

  it("captures and reaps a POSIX group through a verified surviving member", async () => {
    const table = [proc(201, 1, undefined, 100)];
    const fixture = tableFixture(table);
    fixture.onKill = (_pgid, signal) => {
      if (signal === "SIGTERM") fixture.set([]);
    };
    const startTime = spyOn(hostOs(), "processStartTime").mockImplementation(
      (pid) => (pid === 201 ? "member-start" : undefined),
    );
    try {
      expect(captureSeamTree(100)).toEqual([
        { pgid: 100, identity: { pid: 201, token: "member-start" } },
      ]);
      await endSeam({
        seamId: newSeamId(),
        pid: 100,
        roots: [],
        captured: [
          { pgid: 100, identity: { pid: 201, token: "member-start" } },
        ],
        abnormal: true,
      });
      expect(fixture.signals).toEqual([[100, "SIGTERM"]]);
      expect(fixture.table).toEqual([]);
    } finally {
      startTime.mockRestore();
      fixture.restore();
    }
  }, 15_000);

  it("keeps a POSIX member anchor for KILL after its leader exits during grace", async () => {
    const fixture = tableFixture([
      proc(100, 1, undefined, 100),
      proc(201, 100, undefined, 100),
    ]);
    const startTime = spyOn(hostOs(), "processStartTime").mockImplementation(
      (pid) =>
        pid === 100 ? "leader-start" : pid === 201 ? "member-start" : undefined,
    );
    fixture.onKill = (_pgid, signal) => {
      if (signal === "SIGTERM") {
        fixture.set([proc(201, 100, undefined, 100)]);
      } else if (signal === "SIGKILL") {
        fixture.set([]);
      }
    };
    try {
      await endSeam({
        seamId: newSeamId(),
        pid: 100,
        roots: [],
        captured: [
          { pgid: 100, identity: { pid: 100, token: "leader-start" } },
          { pgid: 100, identity: { pid: 201, token: "member-start" } },
        ],
        abnormal: true,
      });
      expect(fixture.signals).toEqual([
        [100, "SIGTERM"],
        [100, "SIGKILL"],
      ]);
    } finally {
      startTime.mockRestore();
      fixture.restore();
    }
  }, 15_000);
});

describe("seam signal proof member anchor", () => {
  it("binds POSIX capture to the member pid so another pid sharing the coarse start cannot authorize signalling", async () => {
    const fixture = tableFixture([
      proc(100, 1, undefined, 100),
      proc(201, 100, undefined, 100),
    ]);
    const startTime = spyOn(hostOs(), "processStartTime").mockImplementation(
      (pid) =>
        pid === 100 || pid === 201 || pid === 202 ? "coarse-second" : undefined,
    );
    try {
      const captured = captureSeamTree(100);
      expect(captured).toEqual([
        { pgid: 100, identity: { pid: 100, token: "coarse-second" } },
        { pgid: 100, identity: { pid: 201, token: "coarse-second" } },
      ]);
      fixture.set([proc(202, 1, undefined, 100)]);
      await endSeam({
        seamId: newSeamId(),
        pid: 100,
        roots: [],
        captured,
        abnormal: true,
      });
      expect(fixture.signals).toEqual([]);
      expect(fixture.table.map((item) => item.pid)).toEqual([202]);
    } finally {
      startTime.mockRestore();
      fixture.restore();
    }
  }, 15_000);

  it("a genuine surviving member sharing the coarse start still authorizes signalling", async () => {
    const fixture = tableFixture([
      proc(100, 1, undefined, 100),
      proc(201, 100, undefined, 100),
    ]);
    const startTime = spyOn(hostOs(), "processStartTime").mockImplementation(
      (pid) =>
        pid === 100 || pid === 201 || pid === 202 ? "coarse-second" : undefined,
    );
    try {
      const captured = captureSeamTree(100);
      expect(captured).toEqual([
        { pgid: 100, identity: { pid: 100, token: "coarse-second" } },
        { pgid: 100, identity: { pid: 201, token: "coarse-second" } },
      ]);
      fixture.set([proc(201, 100, undefined, 100)]);
      fixture.onKill = (_pgid, signal) => {
        if (signal === "SIGTERM") fixture.set([]);
      };
      await endSeam({
        seamId: newSeamId(),
        pid: 100,
        roots: [],
        captured,
        abnormal: true,
      });
      expect(fixture.signals).toEqual([[100, "SIGTERM"]]);
      expect(fixture.table).toEqual([]);
    } finally {
      startTime.mockRestore();
      fixture.restore();
    }
  }, 15_000);

  it("partial evidence from an unreadable surviving anchor is unresolved, not replacement (token)", async () => {
    const fixture = tableFixture([
      proc(201, 100, undefined, 100),
      proc(202, 201, undefined, 100),
    ]);
    const startTime = spyOn(hostOs(), "processStartTime").mockImplementation(
      (pid) => (pid === 202 ? "stranger-start" : undefined),
    );
    try {
      await expect(
        endSeam({
          seamId: newSeamId(),
          pid: 100,
          roots: [],
          captured: [
            { pgid: 100, identity: { pid: 100, token: "leader-start" } },
            { pgid: 100, identity: { pid: 201, token: "member-start" } },
          ],
          abnormal: true,
        }),
      ).rejects.toThrow(SeamCleanupUnresolvedError);
      expect(fixture.signals).toEqual([]);
    } finally {
      startTime.mockRestore();
      fixture.restore();
    }
  }, 15_000);

  it("partial evidence from an unreadable surviving anchor is unresolved, not replacement (startedAt)", async () => {
    const fixture = tableFixture([
      proc(201, 100, undefined, 100),
      proc(202, 201, 1300, 100),
    ]);
    try {
      await expect(
        endSeam({
          seamId: newSeamId(),
          pid: 100,
          roots: [],
          captured: [{ pgid: 100, identity: { pid: 201, startedAt: 1200 } }],
          abnormal: true,
        }),
      ).rejects.toThrow(SeamCleanupUnresolvedError);
      expect(fixture.signals).toEqual([]);
    } finally {
      fixture.restore();
    }
  }, 15_000);

  it("surfaces an unresolved seam when a captured group has no proof", async () => {
    const fixture = tableFixture([proc(400, 1, 1000, 400)]);
    try {
      await expect(
        endSeam({
          seamId: newSeamId(),
          pid: 400,
          roots: [],
          captured: [{ pgid: 400, identity: undefined }],
          abnormal: true,
        }),
      ).rejects.toThrow(SeamCleanupUnresolvedError);
      expect(fixture.signals).toEqual([]);
      expect(fixture.table.map((item) => item.pid)).toEqual([400]);
    } finally {
      fixture.restore();
    }
  }, 15_000);

  it("surfaces an unresolved removal when the snapshot cannot prove the group", async () => {
    const dir = makeTmp("seam-proof-removal-missing-");
    const seamId = newSeamId();
    const release = trackSeamGroup(dir, 500, seamId);
    const fixture = tableFixture([proc(500, 1, undefined, 500)]);
    const startTime = spyOn(hostOs(), "processStartTime").mockImplementation(
      () => undefined,
    );
    try {
      await expect(reapGateProcesses(dir)).rejects.toThrow(
        SeamCleanupUnresolvedError,
      );
      expect(fixture.signals).toEqual([]);
      expect(fixture.table.map((item) => item.pid)).toEqual([500]);
      fixture.set([]);
      await reapGateProcesses(dir);
    } finally {
      startTime.mockRestore();
      fixture.restore();
      release();
    }
  }, 15_000);

  it("surfaces an unresolved takeover when the snapshot cannot prove the group", async () => {
    const launchId = currentLaunchId();
    const fixture = tableFixture([
      {
        ...proc(600, 1, undefined, 600),
        seam: `${launchId}:${newSeamId()}`,
      },
    ]);
    const startTime = spyOn(hostOs(), "processStartTime").mockImplementation(
      () => undefined,
    );
    try {
      await expect(reapLaunchProcesses(launchId)).rejects.toThrow(
        LaunchTakeoverUnresolvedError,
      );
      expect(fixture.signals).toEqual([]);
      expect(fixture.table.map((item) => item.pid)).toEqual([600]);
    } finally {
      startTime.mockRestore();
      fixture.restore();
    }
  }, 15_000);

  it("surfaces unresolved when proof is missing before KILL instead of signalling", async () => {
    let afterTerm = false;
    const processes = spyOn(hostOs(), "processes").mockImplementation(() =>
      afterTerm ? undefined : [proc(950, 1, 1200, 950)],
    );
    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(
      (_pgid, signal) => {
        if (signal === "SIGTERM") afterTerm = true;
      },
    );
    const isGroupAlive = spyOn(hostOs(), "isGroupAlive").mockReturnValue(true);
    try {
      await expect(
        endSeam({
          seamId: newSeamId(),
          pid: 950,
          roots: [],
          captured: [groupProof(950, 1200)],
          abnormal: true,
        }),
      ).rejects.toThrow(SeamCleanupUnresolvedError);
      expect(killGroup.mock.calls).toEqual([[950, "SIGTERM"]]);
    } finally {
      processes.mockRestore();
      killGroup.mockRestore();
      isGroupAlive.mockRestore();
    }
  }, 15_000);
  it("skips tree reap and still releases when pid is missing or invalid", async () => {
    const seamId = newSeamId();
    let releases = 0;
    await endSeam({
      seamId,
      pid: undefined,
      roots: [],
      captured: [],
      abnormal: true,
      release: () => {
        releases += 1;
      },
    });
    await endSeam({
      seamId,
      pid: 1,
      roots: [],
      captured: [],
      abnormal: true,
      release: () => {
        releases += 1;
      },
    });
    expect(releases).toBe(2);
  }, 15_000);
});
