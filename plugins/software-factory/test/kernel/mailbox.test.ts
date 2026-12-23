import { describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { postDigestSteer } from "../../src/kernel/digest.js";
import {
  formatPmAnswers,
  formatSteers,
  formatSteerTurn,
  holdsDir,
  isBoundarySteer,
  markProcessed,
  postSteer,
  readHolds,
  scanInbox,
  steerResponses,
  writeOutbox,
} from "../../src/kernel/mailbox.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";

if (process.platform === "win32") setDefaultTimeout(120_000);

async function setup(): Promise<{
  root: string;
  store: ReturnType<typeof createFolderStore>;
}> {
  const root = makeTmp("factory-mailbox-");
  const store = createFolderStore(path.join(root, "goal"), undefined, {});
  await store.ensureLayout();
  return { root, store };
}

describe("mailbox", () => {
  registerMailboxPart1();
  registerMailboxPart2();
  registerMailboxPart3();
  registerMailboxPart4();
  registerMailboxPart5();
  registerMailboxPart6();
  registerMailboxPart7();
  registerMailboxPart8();
  registerMailboxPart9();
  registerMailboxPart10();
  registerMailboxPart11();
});

function registerMailboxPart1(): void {
  it("writes an inbox file by tmp + rename", async () => {
    const { root, store } = await setup();
    try {
      const rel = await postSteer(store, "s1", "Please keep the API stable.");
      expect(rel).toBe("mailbox/inbox/s1.md");
      expect(fs.readFileSync(path.join(store.goalDir, rel), "utf8")).toBe(
        "Please keep the API stable.\n",
      );
      // The temp sibling is never visible to scanners: only the steer's
      // inbox entry appears once the rename publishes it.
      expect(fs.readdirSync(path.join(store.goalDir, "mailbox/inbox"))).toEqual(
        ["s1.md"],
      );
    } finally {
      removeTree(root);
    }
  });
}

function registerMailboxPart2(): void {
  it("reads the urgent flag from frontmatter and keeps the header out of the steer text", async () => {
    const { root, store } = await setup();
    try {
      await postSteer(
        store,
        "s1",
        "---\nurgent: true\n---\nStop the rollout and consult me.",
      );
      await postSteer(store, "s2", "Take your time with this one.");
      // A leading rule that parses as prose is not frontmatter: keep it as text.
      await postSteer(store, "s3", "---\nTake your time.\n---\nBody");
      // Malformed YAML is not metadata either; the steer still reaches the PM.
      await postSteer(store, "s4", "---\nurgent: [\n---\nBody");
      // Prose with a colon parses as a mapping but carries no recognized key.
      await postSteer(store, "s5", "---\nNote: take your time.\n---\nBody");
      // A recognized key still needs its boolean value to count as metadata.
      await postSteer(store, "s6", '---\nurgent: "yes"\n---\nBody');
      const steers = await scanInbox(store, { settleMs: 0 });
      expect(
        steers.map((steer) => ({
          id: steer.id,
          urgent: steer.urgent,
          text: steer.text,
        })),
      ).toEqual([
        { id: "s1", urgent: true, text: "Stop the rollout and consult me.\n" },
        { id: "s2", urgent: false, text: "Take your time with this one.\n" },
        {
          id: "s3",
          urgent: false,
          text: "---\nTake your time.\n---\nBody\n",
        },
        { id: "s4", urgent: false, text: "---\nurgent: [\n---\nBody\n" },
        {
          id: "s5",
          urgent: false,
          text: "---\nNote: take your time.\n---\nBody\n",
        },
        {
          id: "s6",
          urgent: false,
          text: '---\nurgent: "yes"\n---\nBody\n',
        },
      ]);
    } finally {
      removeTree(root);
    }
  });
}

function registerMailboxPart3(): void {
  it("ignores an inbox file whose size is still changing", async () => {
    const { root, store } = await setup();
    const file = path.join(store.goalDir, "mailbox/inbox/growing.md");
    try {
      fs.writeFileSync(file, "first\n", "utf8");
      const timer = setInterval(
        () => fs.appendFileSync(file, "more\n", "utf8"),
        10,
      );
      const during = await scanInbox(store, { settleMs: 60 });
      clearInterval(timer);
      expect(during).toEqual([]);

      const after = await scanInbox(store, { settleMs: 20 });
      expect(after.map((s) => s.id)).toEqual(["growing"]);
    } finally {
      removeTree(root);
    }
  });
}

function registerMailboxPart4(): void {
  it("identifies a steer by file name: identical text under a new name is a new steer", async () => {
    const { root, store } = await setup();
    try {
      await postSteer(store, "s1", "One decision, please.");
      const [first] = await scanInbox(store, { settleMs: 0 });
      expect(first?.id).toBe("s1");
      await writeOutbox(store, first!.id, `# Steer ${first!.id}\n\nAccepted.`);
      await markProcessed(store, first!);
      await markProcessed(store, first!); // crash replay: already moved

      // Same text, different file name: a second steer the architect must answer.
      await postSteer(store, "s2", "One decision, please.");
      const steers = await scanInbox(store, { settleMs: 0 });
      expect(steers.map((s) => s.id)).toEqual(["s2"]);
      expect(
        fs.existsSync(path.join(store.goalDir, "mailbox/inbox/s2.md")),
      ).toBe(true);

      // Same file name again: a replay of the processed steer, archived silently.
      await postSteer(store, "s1", "One decision, please.");
      expect(
        (await scanInbox(store, { settleMs: 0 })).map((s) => s.id),
      ).toEqual(["s2"]);
      expect(
        fs.existsSync(path.join(store.goalDir, "mailbox/inbox/s1.md")),
      ).toBe(false);
    } finally {
      removeTree(root);
    }
  });
}

function registerMailboxPart5(): void {
  it("reads one hold per steer and ignores files that are not hold YAML", async () => {
    const { root, store } = await setup();
    try {
      const dir = holdsDir(store);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "s1.yaml"),
        "slugs: [alpha, beta]\ngoal: false\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(dir, "s2.yaml"),
        "slugs: []\ngoal: true\n",
        "utf8",
      );
      fs.writeFileSync(path.join(dir, "notes.txt"), "not a hold\n", "utf8");
      fs.writeFileSync(
        path.join(dir, ".draft.yaml"),
        "slugs: [ghost]\ngoal: false\n",
        "utf8",
      );

      expect(await readHolds(store)).toEqual({
        holds: [
          { steer: "s1", slugs: ["alpha", "beta"], goal: false },
          { steer: "s2", slugs: [], goal: true },
        ],
        findings: [],
      });
    } finally {
      removeTree(root);
    }
  });
}

function registerMailboxPart6(): void {
  it("parses steer answers only from steer <id>: lines", async () => {
    const responses = steerResponses(
      {
        status: "done",
        summary: "s",
        concerns: [],
        forward: [
          "steer s1: keep names",
          "unrelated remark",
          "steer plan.x: split it",
          "steer unknown: ignored without a pending steer",
        ],
      },
      ["s1", "plan.x"],
    );
    expect([...responses.entries()]).toEqual([
      ["s1", "keep names"],
      ["plan.x", "split it"],
    ]);
    expect(formatSteers([])).toBe("none");
    const { root, store } = await setup();
    try {
      await postSteer(store, "s3", "line one\nline two");
      const steers = await scanInbox(store, { settleMs: 0 });
      expect(formatSteers(steers)).toBe("- s3 (mailbox/inbox/s3.md): line one");
      expect(formatSteerTurn(steers)).toBe(
        "- s3 (mailbox/inbox/s3.md):\n  line one\n  line two",
      );
      expect(
        formatSteerTurn(steers.map((s) => ({ ...s, epics: ["alpha"] }))),
      ).toBe(
        "- s3 (mailbox/inbox/s3.md) [epics: alpha]:\n  line one\n  line two",
      );
      expect(
        formatSteerTurn(
          steers.map((s) => ({ ...s, epics: ["alpha", "beta"] })),
        ),
      ).toBe(
        "- s3 (mailbox/inbox/s3.md) [epics: alpha, beta]:\n  line one\n  line two",
      );
    } finally {
      removeTree(root);
    }
  });
}

function registerMailboxPart7(): void {
  it("names a targeted architect in its pack answer line", () => {
    expect(
      formatPmAnswers(
        new Map([
          ["s2", { route: "architect" as const }],
          ["s1", { route: { architect: "auth" } }],
          ["s3", { route: "task" as const, answer: "amended alpha" }],
        ]),
      ),
    ).toEqual([
      "- s1 [architect auth]",
      "- s2 [architect]",
      "- s3 [task]: amended alpha",
    ]);
  });

  it("answers from steerAnswers, and a typed answer wins over a legacy forward line", () => {
    const responses = steerResponses(
      {
        status: "done",
        summary: "s",
        concerns: [],
        forward: ["steer s1: stale legacy answer"],
        steerAnswers: [
          { steer: "s1", answer: "typed answer" },
          { steer: "s2", answer: "second steer" },
          { steer: "gone", answer: "not pending" },
        ],
      },
      ["s1", "s2"],
    );
    expect([...responses.entries()]).toEqual([
      ["s1", "typed answer"],
      ["s2", "second steer"],
    ]);
  });
}

function registerMailboxPart8(): void {
  it("answers steer ids containing spaces, colons and quotes", async () => {
    const responses = steerResponses(
      {
        status: "done",
        summary: "s",
        concerns: [],
        forward: [
          "steer my steer: keep names",
          "steer a:b: split it",
          'steer we"ird: quoted too',
          "steer a: wrong split for a:b must not win",
        ],
      },
      ["my steer", "a:b", 'we"ird', "a"],
    );
    expect(responses.get("my steer")).toBe("keep names");
    expect(responses.get("a:b")).toBe("split it");
    expect(responses.get('we"ird')).toBe("quoted too");
    // The longest id wins: "a:b: split it" answers a:b, not a.
    expect(responses.get("a")).toBe("wrong split for a:b must not win");
  });
}

function registerMailboxPart9(): void {
  it("parses at: boundary frontmatter and identifies boundary-wait prose without false positives", async () => {
    const { root, store } = await setup();
    try {
      await postSteer(
        store,
        "s-fm",
        "---\nat: boundary\nepic: auth\n---\nRe-plan the auth split.",
      );
      await postSteer(store, "s-invalid", "---\nat: later\n---\nBody");
      await postSteer(
        store,
        "s-words-1",
        "Wait for the boundary before changing beta.",
      );
      await postSteer(
        store,
        "s-words-2",
        "Evaluate at the next boundary: update INTENT.",
      );
      await postSteer(
        store,
        "s-words-3",
        "Do not touch tasks until the next consult.",
      );
      await postSteer(
        store,
        "s-code-1",
        "Validate inputs at the boundary of the parser.",
      );
      await postSteer(store, "s-code-2", "Keep alpha unmerged until I answer.");

      const steers = new Map(
        (await scanInbox(store, { settleMs: 0 })).map((s) => [s.id, s]),
      );
      expect(steers.get("s-fm")?.at).toBe("boundary");
      expect(steers.get("s-fm")?.epic).toBe("auth");
      expect(steers.get("s-fm")?.text).toBe("Re-plan the auth split.\n");
      expect(steers.get("s-invalid")?.at).toBeUndefined();
      expect(steers.get("s-invalid")?.text).toBe("---\nat: later\n---\nBody\n");

      expect(isBoundarySteer(steers.get("s-fm")!)).toBe(true);
      expect(isBoundarySteer(steers.get("s-words-1")!)).toBe(true);
      expect(isBoundarySteer(steers.get("s-words-2")!)).toBe(true);
      expect(isBoundarySteer(steers.get("s-words-3")!)).toBe(true);
      expect(isBoundarySteer(steers.get("s-invalid")!)).toBe(false);
      expect(isBoundarySteer(steers.get("s-code-1")!)).toBe(false);
      expect(isBoundarySteer(steers.get("s-code-2")!)).toBe(false);
    } finally {
      removeTree(root);
    }
  });
}

function registerMailboxPart10(): void {
  it("refuses steer ids under the kernel's reserved separate- prefix and writes nothing", async () => {
    const { root, store } = await setup();
    try {
      for (const id of ["separate-tests", "separate-", "separate-alpha-1"]) {
        await expect(postSteer(store, id, "Hold beta.")).rejects.toThrow(
          `steer id "${id}" starts with "separate-", a prefix reserved to the kernel's separate holds`,
        );
      }
      expect(await store.mailbox.files("inbox")).toEqual([]);
      expect(await store.mailbox.files("holds")).toEqual([]);
      const tmp = path.join(store.goalDir, "mailbox/.tmp");
      expect(fs.existsSync(tmp) ? fs.readdirSync(tmp) : []).toEqual([]);

      // The kernel's own steer ids avoid the prefix and still post.
      await postSteer(store, "tester-7", "Tester concerns.");
      await postSteer(store, "digest-2-0a1b2c3d", "Launch digest.");
      expect(await store.mailbox.files("inbox")).toEqual([
        "digest-2-0a1b2c3d.md",
        "tester-7.md",
      ]);
    } finally {
      removeTree(root);
    }
  });
}

function registerMailboxPart11(): void {
  it("retries a transient Windows rename when publishing a steer", async () => {
    const { root, store } = await setup();
    const host = hostOs();
    const originalPlatform = host.platform;
    Object.defineProperty(host, "platform", {
      value: "windows",
      configurable: true,
    });
    const origRename = fs.promises.rename.bind(fs.promises);
    try {
      const target = path.join(store.goalDir, "mailbox/inbox/s1.md");
      let calls = 0;
      const spy = spyOn(fs.promises, "rename").mockImplementation(((
        from: Parameters<typeof fs.promises.rename>[0],
        to: Parameters<typeof fs.promises.rename>[1],
      ) => {
        if (String(to) === target) {
          calls += 1;
          if (calls <= 2) {
            return Promise.reject(
              Object.assign(new Error("EPERM: simulated rename"), {
                code: "EPERM",
              }),
            );
          }
        }
        return origRename(from, to);
      }) as typeof fs.promises.rename);
      try {
        await expect(postSteer(store, "s1", "Hold the line.")).resolves.toBe(
          "mailbox/inbox/s1.md",
        );
      } finally {
        spy.mockRestore();
      }
      expect(calls).toBe(3);
      expect(fs.readFileSync(target, "utf8")).toBe("Hold the line.\n");
      expect(
        (await scanInbox(store, { settleMs: 0 })).map((s) => s.id),
      ).toEqual(["s1"]);
      expect(fs.readdirSync(path.join(store.goalDir, "mailbox/inbox"))).toEqual(
        ["s1.md"],
      );
    } finally {
      Object.defineProperty(host, "platform", {
        value: originalPlatform,
        configurable: true,
      });
      removeTree(root);
    }
  });
}

describe("digest steer", () => {
  it("posts again when only the digest body changed, not when nothing did", async () => {
    const root = makeTmp("factory-digest-steer-");
    try {
      const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
      await runtime.store.ensureLayout();
      const post = async (body: string) => {
        await runtime.store.iterations.write(1, "digest.md", body);
        return await postDigestSteer(runtime, 1, "iterations/1/digest.md", {
          broken: [],
          turn: 1,
          turns: 1,
        });
      };
      const first = await post("# Digest\n\ngate red\n- unit\n");
      expect(first?.text).toContain("gate red (2 lines)");
      expect(await post("# Digest\n\ngate red\n- unit\n")).toBeNull();
      const changed = await post("# Digest\n\ngate red\n- lint\n");
      expect(changed).not.toBeNull();
      expect(changed!.id).not.toBe(first!.id);
    } finally {
      removeTree(root);
    }
  });
});
