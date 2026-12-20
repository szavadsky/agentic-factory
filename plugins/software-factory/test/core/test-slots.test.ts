import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { OsProcess } from "../../src/core/os/types.js";
import {
  acquireTestSlot,
  TestSlotTimeoutError,
  testSlotWaitMs,
} from "../../src/core/test-slots.js";
import type { SlotRequest } from "../../src/core/test-slots-types.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";

/** One fake snapshot row for `pid` (snapshot rows carry no start identity). */
function row(pid: number): OsProcess {
  return { pid, ppid: 1, pgid: pid };
}

/**
 * A fake host OS over a fixed process table: presence comes from the rows,
 * start tokens from `tokens` (pid → legacy `processStartTime` token).
 * Counts snapshot reads.
 */
function fakeOs(
  rows: readonly OsProcess[],
  tokens: ReadonlyMap<number, string> = new Map(),
  alive?: (pid: number) => boolean,
): {
  hostOs: SlotRequest["hostOs"];
  reads: () => number;
} {
  let reads = 0;
  return {
    reads: () => reads,
    hostOs: {
      processes: () => {
        reads += 1;
        return [...rows];
      },
      isProcessAlive: (pid) =>
        alive ? alive(pid) : rows.some((proc) => proc.pid === pid),
      processStartTime: (pid) => tokens.get(pid),
    },
  };
}

function setup(): { dir: string; slotDir: string } {
  const dir = makeTmp("factory-test-slots-");
  const slotDir = path.join(dir, "slots");
  fs.mkdirSync(slotDir, { recursive: true });
  return { dir, slotDir };
}

describe("host test slots (proof identity and reclamation)", () => {
  it("bounds the slot wait from FACTORY_SLOT_WAIT_SEC (default 600 s)", () => {
    expect(testSlotWaitMs({})).toBe(600_000);
    expect(testSlotWaitMs({ FACTORY_SLOT_WAIT_SEC: "2" })).toBe(2_000);
    expect(testSlotWaitMs({ FACTORY_SLOT_WAIT_SEC: "0" })).toBe(600_000);
    expect(testSlotWaitMs({ FACTORY_SLOT_WAIT_SEC: "soon" })).toBe(600_000);
  });
  it("reclaims a slot whose holder pid was reused (token differs)", async () => {
    const { dir, slotDir } = setup();
    try {
      const claim = path.join(slotDir, "slot-0");
      fs.writeFileSync(claim, "5150 old-start-token");
      const fake = fakeOs(
        [row(5150), row(process.pid)],
        new Map([
          [5150, "new-start-token"],
          [process.pid, "own-token"],
        ]),
      );
      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs: fake.hostOs,
      });
      expect(release).toBeDefined();
      release?.();
      expect(fs.existsSync(claim)).toBe(false);
    } finally {
      removeTree(dir);
    }
  });

  it("compares an all-digit Linux token via processStartTime, not as epoch ms", async () => {
    const { dir, slotDir } = setup();
    try {
      const claim = path.join(slotDir, "slot-0");
      const tokens = new Map([
        [5150, "555111"],
        [process.pid, "own-token"],
      ]);
      // A snapshot row without startedAt (Linux): the digit token differs
      // from the reused pid's token, so the slot is reclaimed at once —
      // it must not fall back to the two-hour age rule.
      fs.writeFileSync(claim, "5150 987654");
      const reused = fakeOs([row(5150), row(process.pid)], tokens);
      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs: reused.hostOs,
      });
      expect(release).toBeDefined();
      release?.();

      // The same pid carrying its current token is respected.
      fs.writeFileSync(claim, "5150 555111");
      const held = fakeOs([row(5150), row(process.pid)], tokens);
      let polls = 0;
      const blocked = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs: held.hostOs,
        cancelled: () => ++polls > 2,
      });
      expect(blocked).toBeUndefined();
      expect(fs.readFileSync(claim, "utf8")).toBe("5150 555111");
    } finally {
      removeTree(dir);
    }
  });

  it("reclaims a slot whose holder pid is absent from the snapshot", async () => {
    const { dir, slotDir } = setup();
    try {
      fs.writeFileSync(path.join(slotDir, "slot-0"), "424242 some-token");
      const fake = fakeOs([row(process.pid)], new Map([[process.pid, "own"]]));
      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs: fake.hostOs,
      });
      expect(release).toBeDefined();
      release?.();
    } finally {
      removeTree(dir);
    }
  });

  it("does not evict on snapshot absence alone when the liveness probe proves the holder alive", async () => {
    const { dir, slotDir } = setup();
    try {
      const claim = path.join(slotDir, "slot-0");
      fs.writeFileSync(claim, "5150 holder-token");
      // Holder 5150 is absent from the snapshot rows, but the liveness
      // probe proves it alive and its token matches: the claim is respected.
      const held = fakeOs(
        [row(process.pid)],
        new Map([
          [5150, "holder-token"],
          [process.pid, "own-token"],
        ]),
        (pid) => pid === 5150 || pid === process.pid,
      );
      let polls = 0;
      const blocked = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs: held.hostOs,
        cancelled: () => ++polls > 2,
      });
      expect(blocked).toBeUndefined();
      expect(fs.readFileSync(claim, "utf8")).toBe("5150 holder-token");

      // The same absent holder with a differing token is reclaimed: the
      // token compare still catches reuse despite the liveness probe.
      const reused = fakeOs(
        [row(process.pid)],
        new Map([
          [5150, "other-token"],
          [process.pid, "own-token"],
        ]),
        (pid) => pid === 5150 || pid === process.pid,
      );
      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs: reused.hostOs,
      });
      expect(release).toBeDefined();
      release?.();
      expect(fs.existsSync(claim)).toBe(false);
    } finally {
      removeTree(dir);
    }
  });

  it("respects a young legacy '-' claim from a live holder", async () => {
    const { dir, slotDir } = setup();
    try {
      const claim = path.join(slotDir, "slot-0");
      fs.writeFileSync(claim, "5150 -");
      const fake = fakeOs([row(5150), row(process.pid)]);
      let polls = 0;
      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs: fake.hostOs,
        cancelled: () => ++polls > 2,
      });
      expect(release).toBeUndefined();
      expect(fs.readFileSync(claim, "utf8")).toBe("5150 -");
    } finally {
      removeTree(dir);
    }
  });
});

describe("host test slot claim proofs", () => {
  it("keeps an aged tokenless claim from a live holder and names it on timeout", async () => {
    const { dir, slotDir } = setup();
    try {
      const claim = path.join(slotDir, "slot-0");
      fs.writeFileSync(claim, "5150 -");
      const aged = new Date(Date.now() - 3 * 60 * 60 * 1000);
      fs.utimesSync(claim, aged, aged);
      const fake = fakeOs([row(5150), row(process.pid)]);
      let thrown: unknown;
      try {
        await acquireTestSlot({
          dir: slotDir,
          slots: 1,
          hostOs: fake.hostOs,
          timeoutMs: 30,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(TestSlotTimeoutError);
      expect((thrown as TestSlotTimeoutError).holders).toEqual([
        `${claim} held by pid 5150`,
      ]);
      expect(fs.readFileSync(claim, "utf8")).toBe("5150 -");
    } finally {
      removeTree(dir);
    }
  });

  it("keeps an aged claim with an unreadable token until reuse is proven", async () => {
    const { dir, slotDir } = setup();
    try {
      const claim = path.join(slotDir, "slot-0");
      fs.writeFileSync(claim, "5150 holder-token");
      const aged = new Date(Date.now() - 3 * 60 * 60 * 1000);
      fs.utimesSync(claim, aged, aged);
      const unreadable = fakeOs([row(5150), row(process.pid)]);
      let polls = 0;
      const blocked = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs: unreadable.hostOs,
        cancelled: () => ++polls > 2,
      });
      expect(blocked).toBeUndefined();
      expect(fs.readFileSync(claim, "utf8")).toBe("5150 holder-token");

      const reused = fakeOs(
        [row(5150), row(process.pid)],
        new Map([
          [5150, "new-token"],
          [process.pid, "own-token"],
        ]),
      );
      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs: reused.hostOs,
      });
      expect(release).toBeDefined();
      release?.();
      expect(fs.existsSync(claim)).toBe(false);
    } finally {
      removeTree(dir);
    }
  });

  it("frees an aged tokenless claim once the holder is proven gone", async () => {
    const { dir, slotDir } = setup();
    try {
      const claim = path.join(slotDir, "slot-0");
      fs.writeFileSync(claim, "5150 -");
      const aged = new Date(Date.now() - 3 * 60 * 60 * 1000);
      fs.utimesSync(claim, aged, aged);
      const fake = fakeOs(
        [row(process.pid)],
        new Map([[process.pid, "own-token"]]),
      );
      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs: fake.hostOs,
      });
      expect(release).toBeDefined();
      release?.();
      expect(fs.existsSync(claim)).toBe(false);
    } finally {
      removeTree(dir);
    }
  });

  it("keeps an unparsable claim and reports it when the wait times out", async () => {
    const { dir, slotDir } = setup();
    try {
      const claim = path.join(slotDir, "slot-0");
      fs.writeFileSync(claim, "not-a-claim");
      const fake = fakeOs(
        [row(process.pid)],
        new Map([[process.pid, "own-token"]]),
      );
      let thrown: unknown;
      try {
        await acquireTestSlot({
          dir: slotDir,
          slots: 1,
          hostOs: fake.hostOs,
          timeoutMs: 30,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(TestSlotTimeoutError);
      expect((thrown as TestSlotTimeoutError).holders).toEqual([
        `${claim} held by an unknown pid`,
      ]);
      expect(fs.readFileSync(claim, "utf8")).toBe("not-a-claim");
    } finally {
      removeTree(dir);
    }
  });

  it("sweeps orphan .claim-* pending files of dead writers", async () => {
    const { dir, slotDir } = setup();
    try {
      const orphan = path.join(slotDir, ".claim-424242-deadbeef");
      fs.writeFileSync(orphan, "424242 some-token");
      const fake = fakeOs([row(process.pid)], new Map([[process.pid, "own"]]));
      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs: fake.hostOs,
      });
      expect(release).toBeDefined();
      expect(fs.existsSync(orphan)).toBe(false);
      expect(
        fs.readdirSync(slotDir).filter((name) => name.startsWith(".claim-")),
      ).toEqual([]);
      release?.();
    } finally {
      removeTree(dir);
    }
  });

  it("throws TestSlotTimeoutError naming the holders when timeoutMs expires", async () => {
    const { dir, slotDir } = setup();
    try {
      const claim = path.join(slotDir, "slot-0");
      fs.writeFileSync(claim, "5150 holder-token");
      const fake = fakeOs(
        [row(5150), row(process.pid)],
        new Map([
          [5150, "holder-token"],
          [process.pid, "own-token"],
        ]),
      );
      let thrown: unknown;
      try {
        await acquireTestSlot({
          dir: slotDir,
          slots: 1,
          hostOs: fake.hostOs,
          timeoutMs: 30,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(TestSlotTimeoutError);
      const message = (thrown as Error).message;
      expect(message).toContain(claim);
      expect(message).toContain("5150");
      expect((thrown as TestSlotTimeoutError).holders).toHaveLength(1);
      expect(
        fs.readdirSync(slotDir).filter((name) => name.startsWith(".claim-")),
      ).toEqual([]);
    } finally {
      removeTree(dir);
    }
  });

  it("takes one snapshot per poll, not per claim", async () => {
    const { dir, slotDir } = setup();
    try {
      fs.writeFileSync(path.join(slotDir, "slot-0"), "5150 token-a");
      fs.writeFileSync(path.join(slotDir, "slot-1"), "5151 token-b");
      const fake = fakeOs(
        [row(5150), row(5151), row(process.pid)],
        new Map([
          [5150, "token-a"],
          [5151, "token-b"],
          [process.pid, "own-token"],
        ]),
      );
      let polls = 0;
      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 2,
        hostOs: fake.hostOs,
        cancelled: () => ++polls > 2,
      });
      expect(release).toBeUndefined();
      expect(fake.reads()).toBe(2);
    } finally {
      removeTree(dir);
    }
  });

  it("reuses its own held slot under shareClaim", async () => {
    const { dir, slotDir } = setup();
    try {
      const claim = path.join(slotDir, "slot-0");
      const held = `${process.pid} own-token`;
      fs.writeFileSync(claim, held);
      const fake = fakeOs(
        [row(process.pid)],
        new Map([[process.pid, "own-token"]]),
      );
      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 2,
        hostOs: fake.hostOs,
        shareClaim: true,
      });
      expect(release).toBeDefined();
      expect(fs.readFileSync(claim, "utf8")).toBe(held);
      release?.();
      expect(fs.existsSync(claim)).toBe(false);
    } finally {
      removeTree(dir);
    }
  });

  it("releases only while the claim text still matches", async () => {
    const { dir, slotDir } = setup();
    try {
      const claim = path.join(slotDir, "slot-0");
      const fake = fakeOs(
        [row(process.pid)],
        new Map([[process.pid, "own-token"]]),
      );
      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs: fake.hostOs,
      });
      expect(release).toBeDefined();
      fs.writeFileSync(claim, "9999 1");
      release?.();
      expect(fs.readFileSync(claim, "utf8")).toBe("9999 1");
    } finally {
      removeTree(dir);
    }
  });
});
