import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { triageIntentSlugs } from "../../src/kernel/intent.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outboxOf } from "./steer-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  LINKED_INTENT,
  POINTER,
  REPO_BEFORE,
  REPO_EXPORT,
  dispatchPointerSteer,
  expectCleanCheckout,
  expectRepoIntentCarried,
  intentPath,
  intentRecord,
  packAt,
  packDataAt,
  readIntent,
  repoIntentPath,
  scriptArchitect,
} from "./intent-source-helpers.js";

const REPO_CONFIG =
  "# Run factory config\n\nThe host option is documented here.\n";

const SLUGGED_BEFORE = [
  "# Goal",
  "",
  "## Build",
  "",
  "- [[BuildDemo]] Build the demo.",
  "",
  "## Docs",
  "",
  "Document `skills/run-factory/config.md`; add the machine's address when the bind is a wildcard.",
].join("\n");

const SLUGGED_ANNOTATED = SLUGGED_BEFORE.replace(
  "Document `skills/run-factory/config.md`",
  "[[ShipDocs]] Document `skills/run-factory/config.md`",
);

const SLUGGED_STEERED = SLUGGED_BEFORE.replace(
  "Document `skills/run-factory/config.md`; add the machine's address when the bind is a wildcard.",
  "Document `skills/run-factory/config.md`; export is now in scope.",
);

const ONE_LINE_POINTER =
  "Build the factory fully as specified in `INTENT.md`.\n";

async function triageAnnotatedIntentEditsIntentOnly(): Promise<void> {
  const { repo, goal } = setupFlowRepo({});
  try {
    repo.writeFile("skills/run-factory/config.md", REPO_CONFIG);
    repo.commit("add the cited repo file", ["skills/run-factory/config.md"]);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const note = intentPath(runtime);
    const cited = path.join(
      runtime.paths.goalCheckout,
      "skills/run-factory/config.md",
    );
    fs.writeFileSync(note, SLUGGED_BEFORE, "utf8");
    harness.script((req, ctx) => {
      expect(promptWithFolder(req)).toContain(note);
      expect(promptWithFolder(req)).not.toContain(cited);
      fs.writeFileSync(note, SLUGGED_ANNOTATED, "utf8");
      ctx.writeOutcome(outcome({ summary: "annotated the intent in place" }));
      return fakeTurnResult(req);
    });

    expect(await triageIntentSlugs(runtime, 1)).toBeUndefined();
    expect(fs.readFileSync(note, "utf8")).toBe(SLUGGED_ANNOTATED);
    expect(fs.readFileSync(cited, "utf8")).toBe(REPO_CONFIG);
    expectCleanCheckout(runtime, repo);
    const record = (await runtime.store.listRecords()).find(
      (entry) => entry.step === "intent",
    );
    expect(record?.diff).toContain("--- intent.md");
    expect(record?.diff).toContain("+[[ShipDocs]]");
    expect(record?.commit).toBeUndefined();
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function steerAnnotatedIntentEditsIntentOnly(): Promise<void> {
  const { repo, goal } = setupFlowRepo({});
  try {
    repo.writeFile("skills/run-factory/config.md", REPO_CONFIG);
    repo.commit("add the cited repo file", ["skills/run-factory/config.md"]);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const note = intentPath(runtime);
    const cited = path.join(
      runtime.paths.goalCheckout,
      "skills/run-factory/config.md",
    );
    harness.script(
      (req, ctx) => {
        expect(promptWithFolder(req)).toContain(note);
        expect(promptWithFolder(req)).not.toContain(cited);
        fs.writeFileSync(note, SLUGGED_STEERED, "utf8");
        ctx.writeOutcome(outcome({ summary: "the intent now covers export" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug: "s1", step: "intent" }) },
    );

    const dispatched = await dispatchPointerSteer(
      harness,
      runtime,
      SLUGGED_BEFORE,
    );
    expect(dispatched.reason).toBe("boundary");
    expect(readIntent(runtime)).toBe(SLUGGED_STEERED);
    expect(fs.readFileSync(cited, "utf8")).toBe(REPO_CONFIG);
    expectCleanCheckout(runtime, repo);
    const record = await intentRecord(runtime);
    expect(record?.diff).toContain("--- intent.md");
    expect(record?.diff).toContain("export is now in scope.");
    expect(record?.commit).toBeUndefined();
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function carriesOneLinePointerSteerIntoRepoIntent(): Promise<void> {
  const { repo, goal } = setupFlowRepo({});
  try {
    repo.writeFile("INTENT.md", REPO_BEFORE);
    repo.commit("add the repo intent", ["INTENT.md"]);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const source = repoIntentPath(runtime);
    harness.script(
      (req, ctx) => {
        expect(promptWithFolder(req)).toContain(source);
        fs.writeFileSync(source, REPO_EXPORT, "utf8");
        ctx.writeOutcome(
          outcome({ summary: "the repo intent now covers export" }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug: "s1", step: "intent" }) },
    );

    const dispatched = await dispatchPointerSteer(
      harness,
      runtime,
      ONE_LINE_POINTER,
    );
    expect(dispatched.reason).toBe("boundary");
    expect(readIntent(runtime)).toBe(ONE_LINE_POINTER);
    expect(fs.readFileSync(source, "utf8")).toBe(REPO_EXPORT);
    expectCleanCheckout(runtime, repo);
    const record = await intentRecord(runtime);
    expect(record?.diff).toContain("--- INTENT.md");
    expect(record?.diff).toContain("+Export is in scope.");
    expect(record?.commit).toBeDefined();
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function carriesSteerIntoRepoIntent(): Promise<void> {
  const { repo, goal } = setupFlowRepo({});
  try {
    repo.writeFile("INTENT.md", REPO_BEFORE);
    repo.commit("add the repo intent", ["INTENT.md"]);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const source = repoIntentPath(runtime);
    harness.script(
      (req, ctx) => {
        expect(promptWithFolder(req)).toContain(source);
        fs.writeFileSync(source, REPO_EXPORT, "utf8");
        ctx.writeOutcome(
          outcome({ summary: "the repo intent now covers export" }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug: "s1", step: "intent" }) },
    );

    const dispatched = await dispatchPointerSteer(harness, runtime);
    expect(dispatched.reason).toBe("boundary");
    // The pointer note is untouched; the repo file it names is edited and
    // committed on the goal branch, so a later reset cannot lose it.
    await expectRepoIntentCarried(runtime, repo, source);

    scriptArchitect(harness, runtime, {
      summary: "the plan follows the repo intent",
      answer: "repo intent carried",
    });
    const boundary = await runBoundary(runtime, { relaunch: false });
    expect(boundary.decision).toBe("continue");
    expect(readIntent(runtime)).toBe(POINTER);
    expect(fs.readFileSync(source, "utf8")).toBe(REPO_EXPORT);
    const pack = packAt(runtime, boundary.packPath);
    expect(pack).toContain(
      "## Intent changes (carried by the intent agent; the plan follows the diff)",
    );
    expect(pack).toContain("1 intent change: s1");
    const data = packDataAt(runtime, boundary.packPath);
    expect(data).toContain("--- INTENT.md");
    expect(data).toContain("+Export is in scope.");
    expect(data).toContain("mailbox/inbox/s1.md");
    expect(data).toContain("- s1 [intent]");
    expect(outboxOf(runtime, "s1")).toContain("repo intent carried");
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function carriesSteerIntoLinkedRepoIntent(): Promise<void> {
  const { repo, goal } = setupFlowRepo({});
  try {
    repo.writeFile("INTENT.md", LINKED_INTENT);
    repo.writeFile("intent/core.md", REPO_BEFORE);
    repo.commit("add the repo intent", ["INTENT.md", "intent/core.md"]);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const central = repoIntentPath(runtime);
    const linked = path.join(runtime.paths.goalCheckout, "intent", "core.md");
    harness.script(
      (req, ctx) => {
        expect(promptWithFolder(req)).toContain(central);
        fs.writeFileSync(linked, REPO_EXPORT, "utf8");
        ctx.writeOutcome(
          outcome({ summary: "the linked repo intent now covers export" }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug: "s1", step: "intent" }) },
    );

    const dispatched = await dispatchPointerSteer(harness, runtime);
    expect(dispatched.reason).toBe("boundary");
    // The pointer note and the central index are untouched; only the repo
    // file the index links is edited and committed on the goal branch, so a
    // later reset cannot lose it.
    expect(readIntent(runtime)).toBe(POINTER);
    expect(fs.readFileSync(central, "utf8")).toBe(LINKED_INTENT);
    expect(fs.readFileSync(linked, "utf8")).toBe(REPO_EXPORT);
    expectCleanCheckout(runtime, repo);
    const record = await intentRecord(runtime);
    expect(record?.diff).toContain("--- intent/core.md");
    expect(record?.diff).toContain("+Export is in scope.");
    expect(record?.commit).toBeDefined();
    expect(record?.checkoutWrites).toEqual(["INTENT.md", "intent/core.md"]);
    const ancestor = repo.git(
      ["merge-base", "--is-ancestor", record!.commit!, "HEAD"],
      { cwd: runtime.paths.goalCheckout, allowFail: true },
    );
    expect(ancestor.code).toBe(0);
    expect(
      (await runtime.store.listRecords()).some(
        (entry) => entry.step === "containment",
      ),
    ).toBe(false);

    scriptArchitect(harness, runtime, {
      summary: "the plan follows the linked repo intent",
      answer: "linked repo intent carried",
    });
    const boundary = await runBoundary(runtime, { relaunch: false });
    expect(boundary.decision).toBe("continue");
    expect(readIntent(runtime)).toBe(POINTER);
    expect(fs.readFileSync(central, "utf8")).toBe(LINKED_INTENT);
    expect(fs.readFileSync(linked, "utf8")).toBe(REPO_EXPORT);
    const pack = packAt(runtime, boundary.packPath);
    expect(pack).toContain(
      "## Intent changes (carried by the intent agent; the plan follows the diff)",
    );
    expect(pack).toContain("1 intent change: s1");
    const data = packDataAt(runtime, boundary.packPath);
    expect(data).toContain("--- intent/core.md");
    expect(data).toContain("+Export is in scope.");
    expect(data).toContain("mailbox/inbox/s1.md");
    expect(data).toContain("- s1 [intent]");
    expect(outboxOf(runtime, "s1")).toContain("linked repo intent carried");
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function restoresRepoIntentWhenAgentCarriesNothing(): Promise<void> {
  const { repo, goal } = setupFlowRepo({});
  try {
    repo.writeFile("INTENT.md", REPO_BEFORE);
    repo.commit("add the repo intent", ["INTENT.md"]);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const source = repoIntentPath(runtime);
    harness.script(
      (req, ctx) => {
        fs.appendFileSync(source, "\nHalf an edit.\n", "utf8");
        ctx.writeOutcome(
          outcome({
            status: "blocked",
            summary: "the steer does not say what to remove",
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug: "s1", step: "intent" }) },
    );

    const dispatched = await dispatchPointerSteer(harness, runtime);
    expect(dispatched.reason).toBe("boundary");
    // A half edit never reaches the owner's source and is never committed.
    expect(fs.readFileSync(source, "utf8")).toBe(REPO_BEFORE);
    expect(readIntent(runtime)).toBe(POINTER);
    expectCleanCheckout(runtime, repo);
    expect((await intentRecord(runtime))?.commit).toBeUndefined();

    scriptArchitect(harness, runtime, {
      summary: "the repo intent is unchanged",
      answer: "left for the architect",
    });
    const boundary = await runBoundary(runtime, { relaunch: false });
    expect(boundary.decision).toBe("continue");
    expect(fs.readFileSync(source, "utf8")).toBe(REPO_BEFORE);
    const pack = packAt(runtime, boundary.packPath);
    expect(pack).toContain("1 intent change: s1");
    expect(pack).toContain("not carried: blocked:");
    expect(pack).toContain("the steer still needs the architect");
    const data = packDataAt(runtime, boundary.packPath);
    expect(data).toContain("blocked:");
    expect(pack).not.toContain("+Export is in scope.");
    expect(outboxOf(runtime, "s1")).toContain("left for the architect");
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function keepsPointerNoteWhenAgentEditsIt(): Promise<void> {
  const { repo, goal } = setupFlowRepo({});
  try {
    repo.writeFile("INTENT.md", REPO_BEFORE);
    repo.commit("add the repo intent", ["INTENT.md"]);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    const source = repoIntentPath(runtime);
    harness.script(
      (req, ctx) => {
        fs.appendFileSync(intentPath(runtime), "\nHalf an edit.\n", "utf8");
        ctx.writeOutcome(outcome({ summary: "edited the note instead" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug: "s1", step: "intent" }), fallback: true },
    );

    const dispatched = await dispatchPointerSteer(harness, runtime);
    expect(dispatched.reason).toBe("boundary");
    // The reminder sees the owner's note restored, and the unchanged source
    // keeps failing: the pointer note never becomes the agent's edit.
    expect(readIntent(runtime)).toBe(POINTER);
    expect(fs.readFileSync(source, "utf8")).toBe(REPO_BEFORE);
    expectCleanCheckout(runtime, repo);
    const record = await intentRecord(runtime);
    expect(record?.diff).toBeUndefined();
    expect(record?.commit).toBeUndefined();

    scriptArchitect(harness, runtime, {
      summary: "the steer reaches me with no intent change",
      answer: "the repo intent stays as written",
    });
    const boundary = await runBoundary(runtime, { relaunch: false });
    expect(boundary.decision).toBe("continue");
    const pack = packAt(runtime, boundary.packPath);
    expect(pack).toContain("not carried:");
    expect(pack).toContain("the steer still needs the architect");
    expect(readIntent(runtime)).toBe(POINTER);
    expect(fs.readFileSync(source, "utf8")).toBe(REPO_BEFORE);
    expect(outboxOf(runtime, "s1")).toContain(
      "the repo intent stays as written",
    );
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("intent source triage", () => {
  it.skipIf(process.platform === "win32")(
    "annotates only the goal intent when the slugged intent cites a repo file",
    triageAnnotatedIntentEditsIntentOnly,
  );
});

describe("intent source steer", () => {
  it.skipIf(process.platform === "win32")(
    "edits only the goal intent when the slugged intent cites a repo file",
    steerAnnotatedIntentEditsIntentOnly,
  );
  it.skipIf(process.platform === "win32")(
    "edits the repo file a one-line pointer note names",
    carriesOneLinePointerSteerIntoRepoIntent,
  );
  it.skipIf(process.platform === "win32")(
    "edits the repo file a pointer note names, commits it on the goal branch and leaves the note untouched",
    carriesSteerIntoRepoIntent,
  );
  it.skipIf(process.platform === "win32")(
    "edits only the repo file a central intent index links, commits it on the goal branch and leaves the index untouched",
    carriesSteerIntoLinkedRepoIntent,
  );
  it.skipIf(process.platform === "win32")(
    "restores a half-edited repo intent and hands the steer to the architect",
    restoresRepoIntentWhenAgentCarriesNothing,
  );
  it.skipIf(process.platform === "win32")(
    "keeps the pointer note out of the intent turn even when the agent edits it",
    keepsPointerNoteWhenAgentEditsIt,
  );
});
