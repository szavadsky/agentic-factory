import { describe, expect, it, spyOn } from "bun:test";
import { hostOs } from "../../src/core/os/index.js";
import type { OsProcess } from "../../src/core/os/types.js";
import { newSeamId } from "../../src/core/seam-marker.js";
import {
  endSeam,
  SeamCleanupUnresolvedError,
  reapGateProcesses,
  REAP_SETTLE_MS,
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
        await expect(
          endSeam({
            seamId: newSeamId(),
            pid: 900,
            roots: [],
            captured: [groupProof(900, 1000)],
            abnormal: true,
          }),
        ).rejects.toThrow(SeamCleanupUnresolvedError);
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
      await expect(
        endSeam({
          seamId,
          pid: 100,
          roots: [],
          captured: [groupProof(100, 1200)],
          abnormal: true,
          release,
        }),
      ).rejects.toThrow(SeamCleanupUnresolvedError);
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
      await expect(
        endSeam({
          seamId,
          pid: 200,
          roots: [],
          captured: [groupProof(200, 1200)],
          abnormal: true,
          release,
        }),
      ).rejects.toThrow(SeamCleanupUnresolvedError);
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
        await expect(
          endSeam({
            seamId,
            pid: 100,
            roots: [],
            captured: [groupProof(100, 1200)],
            abnormal: true,
            release,
          }),
        ).rejects.toThrow(SeamCleanupUnresolvedError);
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
        await expect(
          endSeam({
            seamId,
            pid: 100,
            roots: [],
            captured: [groupProof(100, 1200)],
            abnormal: true,
            release,
          }),
        ).rejects.toThrow(SeamCleanupUnresolvedError);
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
});
