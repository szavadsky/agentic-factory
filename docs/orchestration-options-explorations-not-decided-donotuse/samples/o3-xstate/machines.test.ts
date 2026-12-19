import { describe, expect, test } from "bun:test";
import { createActor, fromPromise, toPromise } from "xstate";
import { compileConsult } from "./consult";
import { concern, fold, freshFor, type ConcernEvent } from "./concern";
import { launch, type Facts } from "./launch";
import { attemptsFor, pmLadder, type Validation } from "./pm-ladder";

const run = async (machine: Parameters<typeof createActor>[0], input: unknown) =>
  toPromise(createActor(machine, { input } as never).start());

describe("PM ladder (one machine, per-mode actors)", () => {
  const mode = (verdicts: Validation[], log: string[]) =>
    pmLadder.provide({
      actors: {
        turn: fromPromise(async ({ input }) => {
          log.push(`${input.attempt.alias}:${input.attempt.mandate}:${input.failure.join("|")}`);
          return log.length;
        }),
        validate: fromPromise(async () => verdicts.shift()!),
        commit: fromPromise(async () => { log.push("commit"); }),
        rollback: fromPromise(async () => { log.push("rollback"); }),
      },
    });

  test("attempts: alias chain x attemptsPerTier", () => {
    expect(attemptsFor(["pm", "pm-strong"], 2).map((a) => `${a.alias}/${a.mandate}`)).toEqual([
      "pm/first", "pm/retry", "pm-strong/escalated-first", "pm-strong/escalated-retry",
    ]);
  });

  test("reject then accept carries the failure into the retry", async () => {
    const log: string[] = [];
    const out = await run(mode([{ kind: "reject", reasons: ["bad dep"] }, { kind: "accept", value: 1 }], log), {
      attempts: attemptsFor(["pm"], 2),
    });
    expect(out).toEqual({ status: "accepted", value: 1, failure: ["bad dep"] });
    expect(log).toEqual(["pm:first:", "rollback", "pm:retry:bad dep", "commit"]);
  });

  test("every attempt rejected -> exhausted with the last reasons", async () => {
    const log: string[] = [];
    const out = await run(mode([1, 2, 3].map((n) => ({ kind: "reject" as const, reasons: [`r${n}`] })), log), {
      attempts: attemptsFor(["pm", "pm-strong"], 1).concat(attemptsFor(["pm"], 1)),
    });
    expect(out).toMatchObject({ status: "exhausted", failure: ["r3"] });
  });

  test("escalated question exits; validated-at-infra commits then stops", async () => {
    expect(await run(mode([{ kind: "reject", reasons: ["?"], exit: "asked" }], []), { attempts: attemptsFor(["pm"], 2) }))
      .toMatchObject({ status: "exit", value: "asked" });
    const log: string[] = [];
    expect(await run(mode([{ kind: "acceptThenStop", value: "routes" }], log), { attempts: attemptsFor(["pm"], 2) }))
      .toMatchObject({ status: "stopped", value: "routes" });
    expect(log).toContain("commit");
  });
});

describe("consult compiled from architecture.flows", () => {
  const consult = (cfg: Parameters<typeof compileConsult>[0], edits: boolean[], log: string[], decision = "continue") =>
    compileConsult(cfg).provide({
      actors: {
        reportsUp: fromPromise(async () => void log.push("reports")),
        ownerTurn: fromPromise(async () => (log.push("owner"), decision)),
        directionsDown: fromPromise(async () => void log.push("directions")),
        customTurn: fromPromise<string[], { id: string }>(async ({ input }) => (log.push(`custom:${input.id}`), [`${input.id} finding`])),
        readPlan: fromPromise<{ technical: string[] }, { plan: string; carried: string[] }>(async ({ input }) => (log.push(`read:${input.plan}:${input.carried.length}`), { technical: ["t"] })),
        answerPlan: fromPromise<{ edited: boolean }, { plan: string }>(async ({ input }) => (log.push(`answer:${input.plan}`), { edited: edits.shift() ?? false })),
        pmStage: fromPromise(async () => (log.push("pm"), "continue")),
      },
    } as never);

  test("today's later flow: one return per plan (rereads 0)", async () => {
    const log: string[] = [];
    const steps = ["architect", "codereview", "planreview", "pm"].map((id) => ({ id }));
    const out = await run(consult({ steps, rereads: 0, returnOn: "technical" }, [true], log), { plans: ["goal", "epic-a"], rereads: 0 });
    expect(out).toBe("continue");
    expect(log).toEqual([
      "reports", "owner", "directions", "custom:codereview",
      "read:goal:1", "answer:goal", "read:epic-a:1", "answer:epic-a", "pm",
    ]);
  });

  test("rereads 1: an edited answer gets one fresh read, then moves on", async () => {
    const log: string[] = [];
    const steps = ["architect", "planreview", "pm"].map((id) => ({ id }));
    await run(consult({ steps, rereads: 1, returnOn: "technical" }, [true, true], log), { plans: ["goal"], rereads: 1 });
    expect(log).toEqual(["reports", "owner", "directions", "read:goal:0", "answer:goal", "read:goal:0", "answer:goal", "pm"]);
  });

  test("owner decides done: no plan review, no PM", async () => {
    const log: string[] = [];
    const steps = ["architect", "planreview", "pm"].map((id) => ({ id }));
    expect(await run(consult({ steps, rereads: 0, returnOn: "technical" }, [], log, "done"), { plans: ["goal"], rereads: 0 })).toBe("done");
    expect(log).toEqual(["reports", "owner"]);
  });

  test("STOP during a turn lets it finish and starts no further step", async () => {
    const log: string[] = [];
    const steps = ["architect", "planreview", "pm"].map((id) => ({ id }));
    const machine = consult({ steps, rereads: 0, returnOn: "technical" }, [], log).provide({
      actors: { ownerTurn: fromPromise(async () => (actor.send({ type: "stop" }), log.push("owner"), "continue")) },
    } as never);
    const actor = createActor(machine, { input: { plans: ["goal"], rereads: 0 } } as never).start();
    expect(await toPromise(actor)).toBe("stopped");
    expect(log).toEqual(["reports", "owner"]);
  });
});

describe("launch coordinator", () => {
  const facts: Facts = { unreadableArtifacts: false, frontDue: false, boundaryOwed: true, gatingIncident: false, urgentSteer: false, iterationsLeft: true };
  const stage = (name: string, log: string[], outs: Record<string, string[]>) =>
    fromPromise(async () => {
      log.push(name);
      return { next: outs[name]?.shift() ?? "settled" };
    });
  const coordinator = (log: string[], outs: Record<string, string[]>, boundary: string[]) =>
    launch.provide({
      actors: {
        boundary: fromPromise(async () => (log.push("boundary"), boundary.shift()!)),
        dispatch: fromPromise(async () => (log.push("waves"), "quiet")),
        ...Object.fromEntries(["steward", "stallPm", "keptLand", "goalCheck", "epicChecks"].map((n) => [n, stage(n, log, outs)])),
      },
    } as never);

  test("relaunch owing a boundary: boundary -> waves -> wave end in locked order -> next boundary", async () => {
    const log: string[] = [];
    const out = await run(coordinator(log, { goalCheck: ["resumed"] }, ["waves", "done"]), { facts });
    expect(out).toBe("done");
    expect(log).toEqual([
      "boundary", "waves", "steward", "stallPm", "keptLand", "goalCheck",
      "waves", "steward", "stallPm", "keptLand", "goalCheck", "epicChecks", "boundary",
    ]);
  });

  test("gating incident skips steward, kept landing and checks but keeps stall judgment", async () => {
    const log: string[] = [];
    await run(coordinator(log, {}, ["waves", "blocked"]), { facts: { ...facts, gatingIncident: true } });
    expect(log).toEqual(["boundary", "waves", "stallPm", "boundary"]);
  });
});

describe("concern disposition fold", () => {
  const ev = (...events: ConcernEvent[]) => events;

  test("an unjudged concern cannot be referred; it waits for the PM (7b6306855)", () => {
    const s = fold(concern, { gate: false }, ev({ type: "raised", seq: 1 }, { type: "referred", to: "architect", seq: 2 }));
    expect(s.value).toEqual({ open: "unjudged" });
  });

  test("the architect seeing a gate concern does not close it; green does (e21d2423a)", () => {
    const base = ev({ type: "raised", seq: 1 }, { type: "pm.held", seq: 2 }, { type: "referred", to: "architect", seq: 3 }, { type: "architect.addressed", seq: 4 });
    expect(fold(concern, { gate: true }, base).value).toEqual({ open: "referred" });
    expect(fold(concern, { gate: false }, base).value).toEqual({ closed: "addressed" });
    expect(fold(concern, { gate: true }, [...base, { type: "gate.green", seq: 5 }]).value).toEqual({ closed: "resolved" });
  });

  test("an agreed dismissal reopens only on new evidence (c231bdef1)", () => {
    const base = ev({ type: "raised", seq: 1 }, { type: "pm.tracked", slug: "t", seq: 2 }, { type: "reply.agreed", seq: 3 });
    expect(fold(concern, { gate: false }, [...base, { type: "raised", seq: 1 }]).value).toEqual({ closed: "dismissed" });
    expect(fold(concern, { gate: false }, [...base, { type: "raised", seq: 9 }]).value).toEqual({ open: "unjudged" });
  });

  test("an audience sees a concern again only after a newer raise (b829ae23c)", () => {
    const shown = fold(concern, { gate: false }, ev({ type: "raised", seq: 1 }, { type: "shown", audience: "architect", seq: 2 }));
    expect(freshFor(shown, "architect")).toBe(false);
    const raised = fold(concern, { gate: false }, ev({ type: "raised", seq: 1 }, { type: "shown", audience: "architect", seq: 2 }, { type: "raised", seq: 3 }));
    expect(freshFor(raised, "architect")).toBe(true);
  });
});
