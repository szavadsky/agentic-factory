import { describe, expect, it } from "bun:test";
import { SECTION_HEADINGS } from "../../src/kernel/context-pack/append.js";
import {
  forwardedExactEntryPointer,
  forwardedOmittedCue,
  PACK_SECTION_MAX_BYTES,
  PACK_TOTAL_MAX_BYTES,
} from "../../src/kernel/context-pack/bounds.js";
import type { ForwardedConcern } from "../../src/kernel/context-pack/types.js";
import { renderContextData } from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { script, task } from "./helpers.js";
import { DATA, packInput, render } from "../helpers/pack-render.js";

function sectionText(pack: string, heading: string): string {
  const start = pack.indexOf(heading);
  if (start < 0) return "";
  const next = pack.indexOf("\n## ", start + heading.length);
  return pack.slice(start, next < 0 ? undefined : next);
}

function forwardedConcern(
  index: number,
  text = `distinct unresolved risk ${index + 1}: cache and ledger disagree`,
): ForwardedConcern {
  return {
    id: `c-scale-${String(index).padStart(3, "0")}`,
    source: `scale task review r${index + 1}`,
    kind: "risk",
    text,
    evidence: `src/scale/file-${index}.ts:${index + 1}`,
  };
}

describe("bounded context pack", () => {
  it("bounds a large forwarded inventory, carries concrete ids and keeps exact data", () => {
    const forwarded = Array.from({ length: 240 }, (_, i) =>
      forwardedConcern(
        i,
        `distinct unresolved risk ${i + 1}: ` + "long detail ".repeat(12),
      ),
    );
    const open = [task("alpha")];
    const closed = Array.from({ length: 12 }, (_, i) => task(`done-${i}`));
    const records = closed.map((entry, i) =>
      script(i + 1, {
        step: "merge",
        slug: entry.slug,
        ok: true,
        commit: "abc",
      }),
    );
    const input = packInput({
      tasks: [...open, ...closed],
      state: derive([...open, ...closed], records),
      forwarded,
    });

    const { pack, calls } = render(input);
    expect(calls).toHaveLength(1);
    const carried = calls[0]!;
    expect(carried.length).toBeGreaterThan(0);
    expect(carried.length).toBeLessThan(forwarded.length);
    expect(Buffer.byteLength(pack, "utf8")).toBeLessThan(PACK_TOTAL_MAX_BYTES);

    const block = sectionText(pack, SECTION_HEADINGS.forwarded);
    expect(Buffer.byteLength(block, "utf8")).toBeLessThan(
      PACK_SECTION_MAX_BYTES,
    );
    expect(block).toContain("- 240 forwarded concerns");
    expect(block).toContain(`- full: ${DATA} (#forwarded)`);
    const previewLines = block
      .split("\n")
      .filter((line) => line.startsWith("- ["));
    expect(previewLines).toHaveLength(carried.length);
    for (const [i, id] of carried.entries()) {
      expect(previewLines[i]).toContain(`\`${id}\``);
    }
    const omitted = forwarded.length - carried.length;
    expect(block).toContain(forwardedOmittedCue(omitted, forwarded.length));
    const omittedId = forwarded[carried.length]!.id;
    expect(block).not.toContain(`\`${omittedId}\``);

    const data = JSON.parse(renderContextData(input)) as {
      tasks: { slug: string }[];
      forwarded: { id: string; text: string }[];
    };
    expect(data.tasks.map((row) => row.slug)).toEqual(["alpha"]);
    expect(data.forwarded).toHaveLength(forwarded.length);
    expect(data.forwarded[0]!.id).toBe(forwarded[0]!.id);
    expect(data.forwarded.at(-1)!.text).toBe(forwarded.at(-1)!.text);
    expect(renderContextData(input)).not.toContain("done-0");
  });

  it("gives one oversized UTF-8 concern an id, a safe excerpt and an exact pointer", () => {
    const text = "🔧界".repeat(2000);
    const concern = forwardedConcern(0, text);
    concern.id = "c-oversized";
    const input = packInput({
      forwarded: [concern],
    });

    const { pack, calls } = render(input);
    expect(calls).toEqual([["c-oversized"]]);
    const block = sectionText(pack, SECTION_HEADINGS.forwarded);
    expect(Buffer.byteLength(block, "utf8")).toBeLessThan(
      PACK_SECTION_MAX_BYTES,
    );
    expect(block).toContain("`c-oversized`");
    expect(block).toContain(forwardedExactEntryPointer("c-oversized", DATA));
    const line = block.split("\n").find((entry) => entry.startsWith("- ["))!;
    expect(line).toContain("🔧界");
    expect(line).toContain("…");
    expect(line).not.toContain("\uFFFD");
    expect(Buffer.from(line, "utf8").toString("utf8")).toBe(line);
    expect(block).not.toContain(text);
    const data = JSON.parse(renderContextData(input)) as {
      forwarded: { text: string }[];
    };
    expect(data.forwarded[0]!.text).toBe(text);
  });

  it("renders a forwarded reason as `decision:` and truncates a long one with an exact pointer", () => {
    const longReason = "decide the seam ".repeat(40);
    const withReason = forwardedConcern(0, "third seam risk");
    withReason.reason = "escalate the third seam";
    const long = forwardedConcern(2, "seam risk");
    long.reason = longReason;
    const input = packInput({
      forwarded: [withReason, forwardedConcern(1, "held seam risk"), long],
    });
    const { pack, calls } = render(input);
    expect(calls).toEqual([["c-scale-000", "c-scale-001", "c-scale-002"]]);
    const block = sectionText(pack, SECTION_HEADINGS.forwarded);
    const line = (id: string) =>
      block.split("\n").find((entry) => entry.includes(`\`${id}\``))!;
    expect(line("c-scale-000")).toContain("third seam risk");
    expect(line("c-scale-000")).toContain("src/scale/file-0.ts:1");
    expect(line("c-scale-000")).toContain("decision: escalate the third seam");
    expect(line("c-scale-000")).toContain("scale task review r1");
    expect(block).toContain(
      "- [risk] `c-scale-001` held seam risk (src/scale/file-1.ts:2) — scale task review r2",
    );
    expect(block).toContain(forwardedExactEntryPointer("c-scale-002", DATA));
    expect(line("c-scale-002")).toContain("decide the seam");
    expect(line("c-scale-002")).toContain("…");
    expect(block).not.toContain(longReason);
    const data = JSON.parse(renderContextData(input)) as {
      forwarded: { reason?: string }[];
    };
    expect(data.forwarded[0]!.reason).toBe("escalate the third seam");
    expect(data.forwarded[2]!.reason).toBe(longReason);
  });

  it("keeps every compact section under the byte caps while preserving required cues", () => {
    const tasks = Array.from({ length: 70 }, (_, i) => task(`t-${i}`));
    const waste = [
      "- first waste line",
      ...Array.from(
        { length: 400 },
        (_, i) => `- waste ${i} UNIQUE_WASTE_LATE ${"w".repeat(40)}`,
      ),
    ].join("\n");
    const assessment = [
      "# Assessment",
      "",
      "assessment first line",
      ...Array.from(
        { length: 300 },
        (_, i) =>
          `assessment line ${i + 1} UNIQUE_ASSESSMENT_LATE ${"a".repeat(40)}`,
      ),
    ].join("\n");
    const input = packInput({
      tasks,
      state: derive(tasks, []),
      forwarded: [forwardedConcern(0, "short risk")],
      previousWaste: waste,
      assessment,
      planReview: {
        iteration: 1,
        reviewers: ["reviewer-a"],
        technical: Array.from({ length: 60 }, (_, i) => ({
          planLine: `line ${i}`,
          finding: `finding ${i} ${"f".repeat(60)}`,
        })),
        planNotes: [],
      },
      steers: Array.from({ length: 60 }, (_, i) => ({
        id: `s-${i}`,
        file: `s-${i}.md`,
        relPath: `mailbox/inbox/${"p".repeat(60)}-${i}.md`,
        text: `steer ${i}`,
        hash: "abc",
        urgent: false,
      })),
      pmAnswers: Array.from(
        { length: 60 },
        (_, i) => `- s-${i}: answered ${"m".repeat(60)}`,
      ),
      intentChanges: Array.from({ length: 40 }, (_, i) => ({
        steer: `inc-${i}`,
        relPath: `mailbox/inbox/inc-${i}.md`,
        record: `rec-${i}`,
        failure: `not carried ${"n".repeat(60)}`,
      })),
      spikeFindings: Array.from({ length: 40 }, (_, i) => ({
        slug: `spike-${i}`,
        finding: `finding ${i}`,
      })),
      setup: ["bun install"],
      gates: [
        {
          id: "test",
          command: "bun test",
          source: "configured" as const,
          tier: "fast" as const,
        },
      ],
      escalation: {
        slug: "wall",
        class: "bigger" as const,
        branch: "factory-task/demo/wall",
        worktree: "/wt/wall",
        head: "abc123",
        summary: "needs architecture",
        concerns: [
          {
            kind: "risk" as const,
            text: "critical reason remains visible",
            evidence: "wall.txt:1",
          },
        ],
      },
    });

    const { pack, calls } = render(input);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(["c-scale-000"]);
    expect(Buffer.byteLength(pack, "utf8")).toBeLessThan(PACK_TOTAL_MAX_BYTES);
    for (const block of pack.split(/\n(?=## )/)) {
      expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(
        PACK_SECTION_MAX_BYTES,
      );
    }
    const escalation = sectionText(pack, SECTION_HEADINGS.escalation);
    expect(escalation).toContain(
      "- decide upscope for task wall: needs architecture; concerns: [risk] critical reason remains visible (wall.txt:1); branch factory-task/demo/wall at abc123",
    );
    expect(escalation).toContain(`- full: ${DATA} (#escalation)`);
    const infra = sectionText(pack, SECTION_HEADINGS.infra);
    expect(infra).toContain("- 1 setup command, 1 gate");
    expect(infra).toContain(`- full: ${DATA} (#infra)`);
    expect(pack).not.toContain("UNIQUE_WASTE_LATE");
    expect(pack).not.toContain("UNIQUE_ASSESSMENT_LATE");
    expect(pack).not.toContain("| t-0 |");
    expect(pack).toContain(`- full: ${DATA} (#previousWaste)`);
    expect(pack).toContain(`- full: ${DATA} (#assessment)`);

    const data = JSON.parse(renderContextData(input)) as {
      tasks: unknown[];
      planReview: { technical: unknown[] };
      forwarded: { text: string }[];
    };
    expect(data.tasks).toHaveLength(tasks.length);
    expect(data.planReview.technical).toHaveLength(60);
    expect(data.forwarded[0]!.text).toBe("short risk");
  });

  it("keeps escalation and an open CI/CD problem actionable and linked under long detail", () => {
    const longCicd = `goal gates red ${"r".repeat(8000)}`;
    const input = packInput({
      escalation: {
        slug: "wall",
        class: "bigger",
        branch: "factory-task/demo/wall",
        worktree: "/wt/wall",
        head: "abc123",
        summary: "needs architecture",
        concerns: Array.from({ length: 140 }, (_, i) => ({
          kind: "risk" as const,
          text: `critical ${i} ${"x".repeat(80)}`,
          evidence: `wall.ts:${i}`,
        })),
      },
      cicdConcern: {
        concernSeq: 7,
        slug: "alpha",
        step: "implement",
        kind: "failing" as const,
        summary: longCicd,
        evidence: "ci-log.txt",
      },
    });

    const { pack, calls } = render(input);
    expect(calls).toHaveLength(1);
    expect(Buffer.byteLength(pack, "utf8")).toBeLessThan(PACK_TOTAL_MAX_BYTES);
    const escalation = sectionText(pack, SECTION_HEADINGS.escalation);
    expect(escalation).toContain(`- full: ${DATA} (#escalation)`);
    expect(escalation).toContain("- decide upscope for task wall:");
    expect(escalation).not.toContain("critical 139");
    expect(Buffer.byteLength(escalation, "utf8")).toBeLessThan(
      PACK_SECTION_MAX_BYTES,
    );
    const infra = sectionText(pack, SECTION_HEADINGS.infra);
    expect(infra).toContain(`- full: ${DATA} (#infra)`);
    expect(infra).toContain(
      "- open goal-branch CI/CD concern (failing, blocks new dev turns): goal gates red",
    );
    expect(infra).not.toContain(longCicd);
    expect(Buffer.byteLength(infra, "utf8")).toBeLessThan(
      PACK_SECTION_MAX_BYTES,
    );
    const data = JSON.parse(renderContextData(input)) as {
      escalation: { concerns: unknown[] };
      infra: { cicdConcern: { summary: string } };
    };
    expect(data.escalation.concerns).toHaveLength(140);
    expect(data.infra.cicdConcern.summary).toBe(longCicd);
  });
});

describe("compact pack selection", () => {
  it("keeps an open CI/CD problem when the preparer selects no infra section", () => {
    const input = packInput({
      packSections: ["debts"],
      cicdConcern: {
        concernSeq: 7,
        slug: "alpha",
        step: "implement",
        kind: "failing",
        summary: "goal gates red",
        evidence: "ci-log.txt",
      },
    });
    const pack = render(input).pack;
    expect(pack).toContain(SECTION_HEADINGS.infra);
    expect(pack).toContain("open goal-branch CI/CD concern");
    expect(pack).toContain("(#paths)");
    expect(pack).toContain("## Debt register");
    expect(pack).toContain("(#debts)");
    expect(pack).not.toContain("## Task status");
  });

  it("preserves compact forwarded previews and collapsed summaries while reporting carried ids", () => {
    const forwarded: ForwardedConcern[] = [
      {
        id: "c-one",
        source: "review r1",
        kind: "risk",
        text: "short risk one",
      },
      {
        id: "c-two",
        source: "review r2",
        kind: "debt",
        text: "short debt two",
        evidence: "src/a.ts:1",
      },
    ];
    const input = packInput({ forwarded });
    const { pack, calls } = render(input);
    expect(calls).toEqual([["c-one", "c-two"]]);
    expect(pack).toContain("- 2 forwarded concerns");
    expect(pack).toContain(`- full: ${DATA} (#forwarded)`);
    expect(pack).toContain("`c-one`");
    expect(pack).toContain("`c-two`");
    expect(pack).not.toContain("- omitted");
    expect(pack).not.toContain("| alpha | ready |");
    expect(pack).toContain("- 1 open task (1 ready)");
  });

  it("reports an empty carried set and carries previews in epic and fallback packs", () => {
    const empty = render(packInput());
    expect(empty.calls).toEqual([[]]);

    const forwarded = [forwardedConcern(0), forwardedConcern(1)];
    const epic = render(
      packInput({
        epic: "alpha",
        forwarded,
      }),
    );
    expect(epic.calls).toEqual([["c-scale-000", "c-scale-001"]]);
    expect(epic.pack).toContain(
      "# Context pack — goal demo, epic `alpha`, iteration 2",
    );
    expect(epic.pack).toContain("`c-scale-000`");
    expect(epic.pack).toContain(`- full: ${DATA} (#forwarded)`);
    expect(epic.pack.length).toBeGreaterThan(200);
  });
});
