import { describe, expect, it } from "bun:test";
import { SECTION_HEADINGS } from "../../src/kernel/context-pack/append.js";
import {
  forwardedExactEntryPointer,
  forwardedOmittedCue,
  PACK_SECTION_MAX_BYTES,
  PACK_TOTAL_MAX_BYTES,
} from "../../src/kernel/context-pack/bounds.js";
import type { ForwardedConcern } from "../../src/kernel/context-pack/types.js";
import {
  type ContextPackInput,
  PACK_SECTIONS,
  renderContextData,
  renderContextPack,
} from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { basePackInput, script, task } from "./helpers.js";

const DATA = "/goal/iterations/2/context-data.json";

function packInput(patch: Partial<ContextPackInput> = {}): ContextPackInput {
  return { ...basePackInput(), dataPath: DATA, ...patch };
}

function render(input: ContextPackInput) {
  const calls: string[][] = [];
  const pack = renderContextPack(input, undefined, (ids) => calls.push(ids));
  return { pack, calls };
}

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
    calibration: index % 2 === 0 ? "architect" : "owner",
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
      fullSections: [],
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
    expect(block).toContain(
      "- 240 forwarded concerns (120 owner, 120 architect)",
    );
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
});

describe("bounded context pack spike findings", () => {
  it("counts a finished spike in the collapsed summary and carries its finish reference, never its body, in the data target", () => {
    const spikeTask = task("probe", { kind: "spike", flow: "spike" });
    const records = [
      script(1, {
        step: "finish",
        slug: "probe",
        ok: true,
        commit: "abc123",
        report: "abc123:.factory/spikes/probe.md",
      }),
    ];
    const state = derive([spikeTask], records);
    expect(state.tasks["probe"]!.status).toBe("finished");
    const finding = {
      slug: "probe",
      finding: "# Finding\nCursor wins.",
      report: "abc123:.factory/spikes/probe.md",
      reportRepo: "/wt/probe",
    };
    const collapsed = packInput({
      tasks: [spikeTask],
      state,
      spikeFindings: [finding],
      fullSections: [],
    });
    const { pack } = render(collapsed);
    expect(pack).toContain("1 spike finding: probe");
    expect(pack).toContain("(#spikeFindings)");
    expect(pack).not.toContain("Cursor wins");
    const data = JSON.parse(renderContextData(collapsed)) as {
      spikeFindings: unknown[];
    };
    expect(data.spikeFindings).toEqual([
      {
        slug: "probe",
        path: ".factory/spikes/probe.md",
        report: "abc123:.factory/spikes/probe.md",
        reportRepo: "/wt/probe",
        bytes: 22,
      },
    ]);
    expect(renderContextData(collapsed)).not.toContain("Cursor wins");
    const full = render(
      packInput({ tasks: [spikeTask], state, spikeFindings: [finding] }),
    ).pack;
    expect(full).toContain(
      "- probe: abc123:.factory/spikes/probe.md in /wt/probe (22 bytes)",
    );
    expect(full).not.toContain("Cursor wins");
  });

  it("marks spike findings without a sealed reference as missing evidence in the index and the data", () => {
    const input = packInput({
      spikeFindings: [
        { slug: "probe", finding: "# Finding\nCursor wins." },
        { slug: "gone", finding: "" },
      ],
    });
    const { pack } = render(input);
    expect(pack).toContain("- probe: no sealed report reference (22 bytes)");
    expect(pack).toContain(
      "- gone: no sealed finding recorded (expected .factory/spikes/gone.md)",
    );
    expect(pack).not.toContain("Cursor wins");
    const data = JSON.parse(renderContextData(input)) as {
      spikeFindings: unknown[];
    };
    expect(data.spikeFindings).toEqual([
      {
        slug: "gone",
        path: ".factory/spikes/gone.md",
        report: null,
        reportRepo: null,
        bytes: 0,
      },
      {
        slug: "probe",
        path: ".factory/spikes/probe.md",
        report: null,
        reportRepo: null,
        bytes: 22,
      },
    ]);
  });
});

describe("bounded context pack", () => {
  it("gives one oversized UTF-8 concern an id, a safe excerpt and an exact pointer", () => {
    const text = "🔧界".repeat(2000);
    const concern = forwardedConcern(0, text);
    concern.id = "c-oversized";
    const input = packInput({
      forwarded: [concern],
      fullSections: PACK_SECTIONS,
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
      fullSections: [],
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
      "- [owner/risk] `c-scale-001` held seam risk (src/scale/file-1.ts:2) — scale task review r2",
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

  it("caps all-full renders by section and total while preserving required cues", () => {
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
      fullSections: PACK_SECTIONS,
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
      outsideChanges: Array.from({ length: 60 }, (_, i) => ({
        detail: `outside change ${i} ${"o".repeat(50)}`,
        records: [`rec-${i}`],
      })),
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
            calibration: "architect" as const,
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
    expect(pack).toContain(SECTION_HEADINGS.escalation);
    expect(pack).toContain("- task: wall");
    expect(pack).toContain("critical reason remains visible");
    expect(pack).toContain("## Infra");
    expect(pack).toContain("- gate test: fast");
    expect(pack).toContain(`- full: ${DATA} (#previousWaste)`);
    expect(pack).toContain(`- full: ${DATA} (#assessment)`);
    expect(pack).not.toContain("UNIQUE_WASTE_LATE");
    expect(pack).not.toContain("UNIQUE_ASSESSMENT_LATE");
    const late = ["steers", "pmAnswers", "intentChanges", "spikeFindings"];
    expect(late.some((section) => pack.includes(`(#${section})`))).toBe(true);

    const data = JSON.parse(renderContextData(input)) as {
      tasks: unknown[];
      outsideChanges: unknown[];
      planReview: { technical: unknown[] };
      forwarded: { text: string }[];
    };
    expect(data.tasks).toHaveLength(tasks.length);
    expect(data.outsideChanges).toHaveLength(60);
    expect(data.planReview.technical).toHaveLength(60);
    expect(data.forwarded[0]!.text).toBe("short risk");
  });

  it("keeps escalation and infra pointers when their full sections exceed the cap", () => {
    const input = packInput({
      fullSections: PACK_SECTIONS,
      escalation: {
        slug: "wall",
        class: "bigger",
        branch: "factory-task/demo/wall",
        worktree: "/wt/wall",
        head: "abc123",
        summary: "needs architecture",
        concerns: Array.from({ length: 140 }, (_, i) => ({
          kind: "risk" as const,
          calibration: "architect" as const,
          text: `critical ${i} ${"x".repeat(80)}`,
          evidence: `wall.ts:${i}`,
        })),
      },
      cicdConcern: {
        concernSeq: 7,
        slug: "alpha",
        step: "implement",
        kind: "failing" as const,
        summary: `goal gates red ${"r".repeat(8000)}`,
        evidence: "ci-log.txt",
      },
    });

    const { pack, calls } = render(input);
    expect(calls).toHaveLength(1);
    expect(Buffer.byteLength(pack, "utf8")).toBeLessThan(PACK_TOTAL_MAX_BYTES);
    const escalation = sectionText(pack, SECTION_HEADINGS.escalation);
    expect(escalation).toContain(`- full: ${DATA} (#escalation)`);
    expect(escalation).not.toContain("critical 139");
    expect(Buffer.byteLength(escalation, "utf8")).toBeLessThan(
      PACK_SECTION_MAX_BYTES,
    );
    const infra = sectionText(pack, SECTION_HEADINGS.infra);
    expect(infra).toContain(`- full: ${DATA} (#infra)`);
    const data = JSON.parse(renderContextData(input)) as {
      escalation: { concerns: unknown[] };
      infra: { cicdConcern: { summary: string } };
    };
    expect(data.escalation.concerns).toHaveLength(140);
    expect(data.infra.cicdConcern.summary).toContain("goal gates red");
  });

  it("preserves normal full rows and collapsed summaries while reporting carried ids", () => {
    const forwarded: ForwardedConcern[] = [
      {
        id: "c-one",
        source: "review r1",
        calibration: "architect",
        kind: "risk",
        text: "short risk one",
      },
      {
        id: "c-two",
        source: "review r2",
        calibration: "owner",
        kind: "debt",
        text: "short debt two",
        evidence: "src/a.ts:1",
      },
    ];
    const input = packInput({ forwarded });
    const full = render(input);
    expect(full.calls).toEqual([["c-one", "c-two"]]);
    expect(full.pack).toContain(
      "- [architect/risk] short risk one — review r1",
    );
    expect(full.pack).toContain(
      "- [owner/debt] short debt two (src/a.ts:1) — review r2",
    );
    expect(full.pack).not.toContain("(#forwarded)");
    expect(full.pack).toContain("| alpha | ready |");

    const collapsed = render({ ...input, fullSections: [] });
    expect(collapsed.calls).toEqual([["c-one", "c-two"]]);
    expect(collapsed.pack).toContain(
      "- 2 forwarded concerns (1 owner, 1 architect)",
    );
    expect(collapsed.pack).toContain(`- full: ${DATA} (#forwarded)`);
    expect(collapsed.pack).toContain("`c-one`");
    expect(collapsed.pack).toContain("`c-two`");
    expect(collapsed.pack).not.toContain("- omitted");
  });

  it("reports an empty carried set and carries previews in epic and fallback packs", () => {
    const empty = render(packInput());
    expect(empty.calls).toEqual([[]]);
    expect(render({ ...packInput(), fullSections: [] }).calls).toEqual([[]]);

    const forwarded = [forwardedConcern(0), forwardedConcern(1)];
    const epic = render(
      packInput({
        epic: "alpha",
        fullSections: [],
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
