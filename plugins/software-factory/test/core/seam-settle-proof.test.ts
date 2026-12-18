import { describe, expect, it, spyOn } from "bun:test";
import { hostOs } from "../../src/core/os/index.js";
import type { OsProcess } from "../../src/core/os/types.js";
import { newSeamId, seamMarker } from "../../src/core/seam-marker.js";
import {
  endSeam,
  REAP_SETTLE_MS,
  reapGateProcesses,
  SeamCleanupUnresolvedError,
  trackSeamGroup,
} from "../../src/core/seam-processes.js";
import type { CapturedGroup } from "../../src/core/types.js";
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

function groupProof(pgid: number, startedAt: number): CapturedGroup {
  return { pgid, identity: { pid: pgid, startedAt } };
}

async function endUnresolvedSeam(
  seamId: string,
  pid: number,
  options: { release?: () => void; captured?: readonly CapturedGroup[] } = {},
): Promise<void> {
  await expect(
    endSeam({
      seamId,
      pid,
      roots: [],
      abnormal: true,
      release: options.release,
      captured: options.captured,
    }),
  ).rejects.toThrow(SeamCleanupUnresolvedError);
}

/** The stubborn-holder cases wait out one real settle deadline; the bun timeout must cover it under load. */
const SETTLE_DEADLINE_TEST_MS = REAP_SETTLE_MS + 30_000;

interface TableFixture {
  readonly signals: Array<[number, NodeJS.Signals]>;
  readonly table: OsProcess[] | undefined;
  onKill: ((pgid: number, signal: NodeJS.Signals) => void) | undefined;
  set(next: OsProcess[] | undefined): void;
  restore(): void;
}

function tableFixture(initial: OsProcess[] | undefined): TableFixture {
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
    (table ?? []).some((item) => item.pgid === pgid),
  );
  return fixture;
}

describe("seam settle proof", () => {
  it(
    "a stubborn holder cannot clear at the settle deadline",
    async () => {
      const fixture = tableFixture([proc(900, 1, 1000, 900)]);
      try {
        await endUnresolvedSeam(newSeamId(), 900, {
          captured: [groupProof(900, 1000)],
        });
        expect(fixture.signals).toContainEqual([900, "SIGTERM"]);
        expect(fixture.signals).toContainEqual([900, "SIGKILL"]);
        expect(fixture.table?.map((item) => item.pid)).toEqual([900]);
      } finally {
        fixture.restore();
      }
    },
    SETTLE_DEADLINE_TEST_MS,
  );

  it("settles only on a fresh clean snapshot taken after signalling", async () => {
    const fixture = tableFixture([proc(910, 1, 1000, 910)]);
    let kills = 0;
    fixture.onKill = (_pgid, signal) => {
      if (signal !== "SIGKILL") return;
      kills += 1;
      if (kills >= 2) fixture.set([]);
    };
    try {
      await endSeam({
        seamId: newSeamId(),
        pid: 910,
        roots: [],
        captured: [groupProof(910, 1000)],
        abnormal: true,
      });
      expect(fixture.table).toEqual([]);
    } finally {
      fixture.restore();
    }
  }, 15_000);

  it("a failed settlement read stays unresolved through removal until verified recovery reaps the unmarked original tree", async () => {
    const dir = makeTmp("seam-settle-failed-read-");
    const seamId = newSeamId();
    const release = trackSeamGroup(dir, 100, seamId);
    const fixture = tableFixture(undefined);
    try {
      await endUnresolvedSeam(seamId, 100, {
        captured: [groupProof(100, 1200)],
        release,
      });
      await expect(reapGateProcesses(dir)).rejects.toThrow(
        SeamCleanupUnresolvedError,
      );
      expect(fixture.signals).toEqual([]);
      fixture.onKill = (_pgid, signal) => {
        if (signal === "SIGTERM") {
          fixture.set(
            (fixture.table ?? []).filter((item) => item.pgid !== _pgid),
          );
        }
      };
      fixture.set([proc(100, 1, 1200, 100), proc(101, 100, 1300, 101)]);
      await reapGateProcesses(dir);
      expect(fixture.signals).toContainEqual([100, "SIGTERM"]);
      expect(fixture.signals).toContainEqual([101, "SIGTERM"]);
      expect(fixture.table).toEqual([]);
    } finally {
      fixture.restore();
      release();
    }
  }, 15_000);

  it("verified recovery spares a replacement on the original pgid and its children", async () => {
    const dir = makeTmp("seam-settle-recycled-");
    const seamId = newSeamId();
    const release = trackSeamGroup(dir, 200, seamId);
    const fixture = tableFixture(undefined);
    try {
      await endUnresolvedSeam(seamId, 200, {
        captured: [groupProof(200, 1200)],
        release,
      });
      fixture.set([proc(200, 1, 9000, 200), proc(201, 200, 9100, 201)]);
      await reapGateProcesses(dir);
      expect(fixture.signals).toEqual([]);
      expect(fixture.table?.map((item) => item.pid)).toEqual([200, 201]);
    } finally {
      fixture.restore();
      release();
    }
  }, 15_000);

  it(
    "removal with a surviving holder stays unresolved, then a verified empty snapshot clears it",
    async () => {
      const dir = makeTmp("seam-settle-removal-stubborn-");
      const seamId = newSeamId();
      const release = trackSeamGroup(dir, 300, seamId);
      const fixture = tableFixture([proc(300, 1, 1000, 300)]);
      try {
        await expect(reapGateProcesses(dir)).rejects.toThrow(
          SeamCleanupUnresolvedError,
        );
        expect(fixture.signals).toContainEqual([300, "SIGTERM"]);
        expect(fixture.signals).toContainEqual([300, "SIGKILL"]);
        expect(fixture.table?.map((item) => item.pid)).toEqual([300]);
        fixture.set([]);
        await reapGateProcesses(dir);
      } finally {
        fixture.restore();
        release();
      }
    },
    SETTLE_DEADLINE_TEST_MS,
  );

  it(
    "a stubborn unmarked descendant keeps endSeam unresolved until verified recovery reaps it",
    async () => {
      const dir = makeTmp("seam-settle-unmarked-descendant-");
      const seamId = newSeamId();
      const release = trackSeamGroup(dir, 100, seamId);
      const fixture = tableFixture([
        proc(100, 1, 1200, 100),
        proc(101, 100, 1300, 101),
      ]);
      fixture.onKill = (_pgid) => {
        if (_pgid === 100) {
          fixture.set(
            (fixture.table ?? []).filter((item) => item.pgid !== _pgid),
          );
        }
      };
      try {
        await endUnresolvedSeam(seamId, 100, {
          captured: [groupProof(100, 1200)],
          release,
        });
        expect(fixture.table?.map((item) => item.pid)).toEqual([101]);
        const signalsBeforeRecovery = fixture.signals.length;
        fixture.onKill = (_pgid) => {
          fixture.set(
            (fixture.table ?? []).filter((item) => item.pgid !== _pgid),
          );
        };
        await reapGateProcesses(dir);
        expect(fixture.signals.slice(signalsBeforeRecovery)).toContainEqual([
          101,
          "SIGTERM",
        ]);
        expect(fixture.table).toEqual([]);
      } finally {
        fixture.restore();
        release();
      }
    },
    SETTLE_DEADLINE_TEST_MS,
  );

  it(
    "a stubborn unmarked descendant keeps reapGateProcesses unresolved until its fresh proof settles",
    async () => {
      const dir = makeTmp("seam-settle-unmarked-descendant-reap-");
      const seamId = newSeamId();
      const release = trackSeamGroup(dir, 100, seamId);
      const fixture = tableFixture(undefined);
      try {
        await endUnresolvedSeam(seamId, 100, {
          captured: [groupProof(100, 1200)],
          release,
        });
        fixture.set([proc(100, 1, 1200, 100), proc(101, 100, 1300, 101)]);
        fixture.onKill = (_pgid) => {
          if (_pgid === 100) {
            fixture.set(
              (fixture.table ?? []).filter((item) => item.pgid !== _pgid),
            );
          }
        };
        await expect(reapGateProcesses(dir)).rejects.toThrow(
          SeamCleanupUnresolvedError,
        );
        expect(fixture.table?.map((item) => item.pid)).toEqual([101]);
        const signalsBeforeRecovery = fixture.signals.length;
        fixture.onKill = (_pgid) => {
          fixture.set(
            (fixture.table ?? []).filter((item) => item.pgid !== _pgid),
          );
        };
        await reapGateProcesses(dir);
        expect(fixture.signals.slice(signalsBeforeRecovery)).toContainEqual([
          101,
          "SIGTERM",
        ]);
        expect(fixture.table).toEqual([]);
      } finally {
        fixture.restore();
        release();
      }
    },
    SETTLE_DEADLINE_TEST_MS,
  );

  it("removal after a failed snapshot spares a replacement on the recorded pgid and reaps the marked member, but stays unresolved while pgid is occupied", async () => {
    const dir = makeTmp("seam-settle-stale-pgid-");
    const seamId = newSeamId();
    const release = trackSeamGroup(dir, 500, seamId);
    const fixture = tableFixture(undefined);
    try {
      await endUnresolvedSeam(seamId, 500, { release });
      fixture.onKill = (pgid) => {
        fixture.set((fixture.table ?? []).filter((item) => item.pgid !== pgid));
      };
      fixture.set([
        proc(500, 1, 9000, 500),
        { ...proc(501, 500, 9100, 501), seam: seamMarker(seamId) },
      ]);
      // Empty captured proofs cannot prove the occupant of pgid 500 is a
      // replacement: the marked member is reaped, pgid 500 is never
      // signalled, and the record stays unresolved until pgid 500 is empty.
      await expect(reapGateProcesses(dir)).rejects.toThrow(
        SeamCleanupUnresolvedError,
      );
      expect(fixture.signals).toEqual([[501, "SIGTERM"]]);
      await expect(reapGateProcesses(dir)).rejects.toThrow(
        SeamCleanupUnresolvedError,
      );
      expect(fixture.signals).toEqual([[501, "SIGTERM"]]);
      fixture.set([]);
      await reapGateProcesses(dir);
      expect(fixture.signals).toEqual([[501, "SIGTERM"]]);
    } finally {
      fixture.restore();
      release();
    }
  }, 15_000);

  it("removal keeps an empty-proof record unresolved while its recorded pgid has live unmarked members and clears when empty", async () => {
    const dir = makeTmp("seam-settle-empty-proof-pgid-");
    const seamId = newSeamId();
    const release = trackSeamGroup(dir, 500, seamId);
    const fixture = tableFixture(undefined);
    try {
      await endUnresolvedSeam(seamId, 500, { release });
      // Live unmarked member on the recorded pgid (its own pid differs):
      // never signalled from pgid alone, and the record survives call to call.
      fixture.set([proc(502, 1, 9000, 500)]);
      await expect(reapGateProcesses(dir)).rejects.toThrow(
        SeamCleanupUnresolvedError,
      );
      expect(fixture.signals).toEqual([]);
      await expect(reapGateProcesses(dir)).rejects.toThrow(
        SeamCleanupUnresolvedError,
      );
      expect(fixture.signals).toEqual([]);
      fixture.set([]);
      await reapGateProcesses(dir);
      expect(fixture.signals).toEqual([]);
    } finally {
      fixture.restore();
      release();
    }
  }, 15_000);
});

describe("seam empty-proof overwrite protection", () => {
  it("a blocked empty-proof record sharing a dir with a sibling captured-proof record survives an unavailable snapshot and stays unresolved while pgid 500 is occupied", async () => {
    const dir = makeTmp("seam-settle-empty-proof-sibling-");
    const seamId = newSeamId();
    const release = trackSeamGroup(dir, 500, seamId);
    const siblingSeamId = newSeamId();
    const siblingRelease = trackSeamGroup(dir, 600, siblingSeamId);
    const fixture = tableFixture(undefined);
    try {
      await endUnresolvedSeam(seamId, 500, { release });
      await endUnresolvedSeam(siblingSeamId, 600, {
        captured: [groupProof(600, 1200)],
        release: siblingRelease,
      });
      // Unavailable snapshot: neither record can be proved or reaped, no
      // group is signalled, and the blocked empty-proof record must survive
      // alongside the sibling captured-proof record.
      await expect(reapGateProcesses(dir)).rejects.toThrow(
        SeamCleanupUnresolvedError,
      );
      expect(fixture.signals).toEqual([]);
      fixture.onKill = (pgid) => {
        fixture.set((fixture.table ?? []).filter((item) => item.pgid !== pgid));
      };
      fixture.set([proc(500, 1, 9000, 500), proc(600, 1, 1200, 600)]);
      // The sibling's verified proof lets it be reaped, but the replacement
      // on pgid 500 is never proved to be the original: pgid 500 is never
      // signalled and the blocked record stays unresolved.
      await expect(reapGateProcesses(dir)).rejects.toThrow(
        SeamCleanupUnresolvedError,
      );
      expect(fixture.signals).toEqual([[600, "SIGTERM"]]);
      expect(fixture.signals).not.toContainEqual([500, "SIGTERM"]);
      expect(fixture.signals).not.toContainEqual([500, "SIGKILL"]);
      await expect(reapGateProcesses(dir)).rejects.toThrow(
        SeamCleanupUnresolvedError,
      );
      expect(fixture.signals).toEqual([[600, "SIGTERM"]]);
      fixture.set([]);
      await reapGateProcesses(dir);
      expect(fixture.signals).toEqual([[600, "SIGTERM"]]);
    } finally {
      fixture.restore();
      release();
      siblingRelease();
    }
  }, 15_000);

  it("killing a marked member followed by an unavailable snapshot does not write the marked group's proof onto the blocked empty-proof record", async () => {
    const dir = makeTmp("seam-settle-empty-proof-marked-snapshot-");
    const seamId = newSeamId();
    const release = trackSeamGroup(dir, 500, seamId);
    const fixture = tableFixture(undefined);
    try {
      await endUnresolvedSeam(seamId, 500, { release });
      fixture.set([
        proc(500, 1, 9000, 500),
        { ...proc(501, 500, 9100, 501), seam: seamMarker(seamId) },
      ]);
      // Killing the marked member is immediately followed by an unavailable
      // snapshot. That failed snapshot must not persist the marked group's
      // proof onto the blocked empty-proof record for pgid 500.
      fixture.onKill = (pgid) => {
        fixture.set((fixture.table ?? []).filter((item) => item.pgid !== pgid));
        if (pgid === 501) fixture.set(undefined);
      };
      await expect(reapGateProcesses(dir)).rejects.toThrow(
        SeamCleanupUnresolvedError,
      );
      expect(fixture.signals).toEqual([[501, "SIGTERM"]]);
      fixture.onKill = (pgid) => {
        fixture.set((fixture.table ?? []).filter((item) => item.pgid !== pgid));
      };
      fixture.set([proc(500, 1, 9000, 500)]);
      // If the marked group's proof had been written onto the blocked
      // record, pgid 500 could be treated as proved: it must instead stay
      // unresolved and never be signalled while it remains occupied.
      await expect(reapGateProcesses(dir)).rejects.toThrow(
        SeamCleanupUnresolvedError,
      );
      expect(fixture.signals).toEqual([[501, "SIGTERM"]]);
      await expect(reapGateProcesses(dir)).rejects.toThrow(
        SeamCleanupUnresolvedError,
      );
      expect(fixture.signals).toEqual([[501, "SIGTERM"]]);
      fixture.set([]);
      await reapGateProcesses(dir);
      expect(fixture.signals).toEqual([[501, "SIGTERM"]]);
    } finally {
      fixture.restore();
      release();
    }
  }, 15_000);
});

describe("seam settle member anchor", () => {
  it(
    "a verified member anchors the group KILL even when the leader pid is reused during grace",
    async () => {
      const fixture = tableFixture([
        proc(100, 1, 1000, 100),
        proc(201, 100, 1100, 100),
      ]);
      fixture.onKill = (_pgid, signal) => {
        if (signal === "SIGTERM") {
          fixture.set([proc(100, 1, 1500, 100), proc(201, 100, 1100, 100)]);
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
            groupProof(100, 1000),
            { pgid: 100, identity: { pid: 201, startedAt: 1100 } },
          ],
          abnormal: true,
        });
        // Group-level collateral accepted: a reused leader pid joined to the
        // anchored group receives the group signal.
        expect(fixture.signals).toEqual([
          [100, "SIGTERM"],
          [100, "SIGKILL"],
        ]);
      } finally {
        fixture.restore();
      }
    },
    SETTLE_DEADLINE_TEST_MS,
  );
});
