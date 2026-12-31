import { describe, expect, it, spyOn } from "bun:test";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { hostOs } from "../../src/core/os/index.js";
import type { OsProcess } from "../../src/core/os/types.js";
import { currentLaunchId, newSeamId } from "../../src/core/seam-marker.js";
import {
  endSeam,
  reapLaunchProcesses,
  reapSeamStrays,
  trackSeamGroup,
} from "../../src/core/seam-processes.js";
import { LaunchTakeoverUnresolvedError } from "../../src/core/seam-registry.js";
import { makeTmp } from "../helpers/tmp.js";

function marked(
  pid: number,
  seamId: string,
  launchId: string = currentLaunchId(),
): OsProcess {
  return {
    pid,
    ppid: 1,
    pgid: pid,
    startedAt: 1000,
    seam: `${launchId}:${seamId}`,
  };
}

interface TableFixture {
  readonly kills: Array<[number, NodeJS.Signals]>;
  table(): OsProcess[] | undefined;
  set(next: OsProcess[] | undefined): void;
  restore(): void;
}

function tableFixture(initial: OsProcess[] | undefined): TableFixture {
  let current = initial;
  const kills: Array<[number, NodeJS.Signals]> = [];
  const processSpy = spyOn(hostOs(), "processes").mockImplementation(
    () => current,
  );
  const killSpy = spyOn(hostOs(), "killGroup").mockImplementation(
    (pgid, signal) => {
      kills.push([pgid, signal]);
      current = current?.filter(
        (proc) => proc.pgid !== pgid && proc.pid !== pgid,
      );
    },
  );
  const aliveSpy = spyOn(hostOs(), "isGroupAlive").mockImplementation((pgid) =>
    (current ?? []).some((proc) => proc.pgid === pgid),
  );
  return {
    kills,
    table: () => current,
    set: (next) => {
      current = next;
    },
    restore: () => {
      processSpy.mockRestore();
      killSpy.mockRestore();
      aliveSpy.mockRestore();
    },
  };
}

describe("nested test sweep ownership", () => {
  it("settles a nested sweep's reparented setsid survivor and spares an outer gate sibling", async () => {
    const launchId = currentLaunchId();
    const gateSeam = newSeamId();
    const sweepSeam = `${gateSeam}/${newSeamId()}`;
    const survivor: OsProcess = {
      ...marked(701, sweepSeam, launchId),
      startedAt: 1200,
    };
    const sibling: OsProcess = {
      ...marked(702, gateSeam, launchId),
      startedAt: 1100,
    };
    const fixture = tableFixture([survivor, sibling]);
    try {
      await endSeam({
        seamId: sweepSeam,
        pid: 700,
        roots: [{ pid: 700, spawnedAt: 1000, endedAt: 1500 }],
        abnormal: false,
      });
      expect(fixture.kills).toEqual([[701, "SIGTERM"]]);
      expect(fixture.table()?.map((proc) => proc.pid)).toEqual([702]);
    } finally {
      fixture.restore();
    }
  });

  it("settles a nested sweep's abnormal end without touching the outer gate sibling", async () => {
    const launchId = currentLaunchId();
    const gateSeam = newSeamId();
    const sweepSeam = `${gateSeam}/${newSeamId()}`;
    const sibling = marked(712, gateSeam, launchId);
    const fixture = tableFixture([
      { ...marked(711, sweepSeam, launchId), startedAt: 1200 },
      sibling,
    ]);
    try {
      await endSeam({
        seamId: sweepSeam,
        pid: 710,
        roots: [{ pid: 710, spawnedAt: 1000, endedAt: 1500 }],
        abnormal: true,
      });
      expect(fixture.kills).toEqual([[711, "SIGTERM"]]);
      expect(fixture.table()?.map((proc) => proc.pid)).toEqual([712]);
    } finally {
      fixture.restore();
    }
  });

  it("keeps a nested sweep owned by the outer launch takeover, sparing another launch", async () => {
    const launchId = currentLaunchId();
    const gateSeam = newSeamId();
    const sweepSeam = `${gateSeam}/${newSeamId()}`;
    const nested = marked(801, sweepSeam, launchId);
    const gate = marked(802, gateSeam, launchId);
    const other = marked(803, sweepSeam, "another-launch");
    const fixture = tableFixture([nested, gate, other]);
    try {
      await reapLaunchProcesses(launchId);
      expect(fixture.kills.map(([pgid]) => pgid).sort((a, b) => a - b)).toEqual(
        [801, 802],
      );
      expect(fixture.table()?.map((proc) => proc.pid)).toEqual([803]);
    } finally {
      fixture.restore();
    }
  });

  it("spares a nested sweep while its enclosing gate is live, then reaps it as a stray", async () => {
    const dir = makeTmp("seam-sweep-live-");
    const gateSeam = newSeamId();
    const sweepSeam = `${gateSeam}/${newSeamId()}`;
    const nested = marked(901, sweepSeam);
    const fixture = tableFixture([nested]);
    const release = trackSeamGroup(dir, 900, gateSeam);
    try {
      await reapSeamStrays();
      expect(fixture.kills).toEqual([]);
      expect(fixture.table()?.map((proc) => proc.pid)).toEqual([901]);

      release();
      await reapSeamStrays();
      expect(fixture.kills).toEqual([[901, "SIGTERM"]]);
      expect(fixture.table()).toEqual([]);
    } finally {
      release();
      fixture.restore();
      removeTreeSync(dir);
    }
  });
});

describe("seam row identity", () => {
  it("proves groups by the identity their row carries while members keep exiting", async () => {
    const seam = `${currentLaunchId()}:${newSeamId()}`;
    // Every snapshot lists a member that is gone before anything else can be
    // read about it, as when a process chain unwinds on a busy host.
    let next = 700;
    const processes = spyOn(hostOs(), "processes").mockImplementation(() => {
      if (next >= 710) return [];
      next += 1;
      return [{ pid: next, ppid: 1, pgid: 700, startToken: `${next}`, seam }];
    });
    const startTime = spyOn(hostOs(), "processStartTime").mockReturnValue(
      undefined,
    );
    const alive = spyOn(hostOs(), "isProcessAlive").mockReturnValue(false);
    const killGroup = spyOn(hostOs(), "killGroup").mockImplementation(() => {});
    try {
      await endSeam({
        seamId: newSeamId(),
        pid: undefined,
        roots: [],
        abnormal: false,
      });
      expect(killGroup.mock.calls).toEqual([]);
      // Settled only once no marked member was left.
      expect(next).toBe(710);
    } finally {
      processes.mockRestore();
      startTime.mockRestore();
      alive.mockRestore();
      killGroup.mockRestore();
    }
  });

  it("leaves a takeover unresolved when a live member's identity cannot be read again", async () => {
    const launchId = currentLaunchId();
    const seam = `${launchId}:${newSeamId()}`;
    const fixture = tableFixture([
      { pid: 700, ppid: 1, pgid: 700, startToken: "700", seam },
    ]);
    const startTime = spyOn(hostOs(), "processStartTime").mockReturnValue(
      undefined,
    );
    const alive = spyOn(hostOs(), "isProcessAlive").mockReturnValue(true);
    try {
      await expect(reapLaunchProcesses(launchId)).rejects.toThrow(
        LaunchTakeoverUnresolvedError,
      );
      expect(fixture.kills).toEqual([]);
    } finally {
      startTime.mockRestore();
      alive.mockRestore();
      fixture.restore();
    }
  });

  it("kills a marked member that joined its group after the captured one exited", async () => {
    const fixture = tableFixture([
      {
        pid: 702,
        ppid: 1,
        pgid: 700,
        startToken: "702",
        seam: `${currentLaunchId()}:${newSeamId()}`,
      },
    ]);
    const startTime = spyOn(hostOs(), "processStartTime").mockImplementation(
      (pid) => `${pid}`,
    );
    try {
      await endSeam({
        seamId: newSeamId(),
        pid: undefined,
        roots: [],
        captured: [{ pgid: 700, identity: { pid: 701, token: "701" } }],
        abnormal: false,
      });
      expect(fixture.kills).toEqual([[700, "SIGTERM"]]);
    } finally {
      startTime.mockRestore();
      fixture.restore();
    }
  });

  it("does not signal a group whose number was reused after the snapshot read it", async () => {
    const seam = `${currentLaunchId()}:${newSeamId()}`;
    const fixture = tableFixture([
      { pid: 700, ppid: 1, pgid: 700, startToken: "ours", seam },
    ]);
    const startTime = spyOn(hostOs(), "processStartTime").mockImplementation(
      () => {
        fixture.set([{ pid: 700, ppid: 1, pgid: 700, startToken: "theirs" }]);
        return "theirs";
      },
    );
    try {
      await endSeam({
        seamId: newSeamId(),
        pid: undefined,
        roots: [],
        abnormal: false,
      });
      expect(fixture.kills).toEqual([]);
    } finally {
      startTime.mockRestore();
      fixture.restore();
    }
  });
});
