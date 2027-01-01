import { describe, expect, it } from "bun:test";
import { renderContextData } from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { packInput, render } from "../helpers/pack-render.js";
import { script, task } from "./helpers.js";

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
      reportResolved: true,
    };
    const collapsed = packInput({
      tasks: [spikeTask],
      state,
      spikeFindings: [finding],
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
        reportResolved: true,
        bytes: 22,
      },
    ]);
    expect(renderContextData(collapsed)).not.toContain("Cursor wins");
  });

  it("marks spike findings without a sealed reference as missing evidence in the index and the data", () => {
    const input = packInput({
      spikeFindings: [
        { slug: "probe", finding: "# Finding\nCursor wins." },
        { slug: "gone", finding: "" },
      ],
    });
    const { pack } = render(input);
    expect(pack).toContain("2 spike findings: gone, probe");
    expect(pack).toContain("(#spikeFindings)");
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
        reportResolved: false,
        bytes: 0,
      },
      {
        slug: "probe",
        path: ".factory/spikes/probe.md",
        report: null,
        reportRepo: null,
        reportResolved: false,
        bytes: 22,
      },
    ]);
  });

  it("marks an unreadable sealed reference beside a fallback finding as a missing sealed report, preserving the reference in the data", () => {
    const input = packInput({
      spikeFindings: [
        {
          slug: "probe",
          finding: "fallback-secret!",
          report: "abc123:.factory/spikes/probe.md",
          reportRepo: "/wt/probe",
          reportResolved: false,
        },
        {
          slug: "gone",
          finding: "",
          report: "def456:.factory/spikes/gone.md",
          reportRepo: "/wt/gone",
          reportResolved: false,
        },
      ],
    });
    const { pack } = render(input);
    expect(pack).toContain("2 spike findings: gone, probe");
    expect(pack).toContain("(#spikeFindings)");
    expect(pack).not.toContain("no sealed report reference");
    expect(pack).not.toContain("fallback-secret!");
    const data = JSON.parse(renderContextData(input)) as {
      spikeFindings: unknown[];
    };
    expect(data.spikeFindings).toEqual([
      {
        slug: "gone",
        path: ".factory/spikes/gone.md",
        report: "def456:.factory/spikes/gone.md",
        reportRepo: "/wt/gone",
        reportResolved: false,
        bytes: 0,
      },
      {
        slug: "probe",
        path: ".factory/spikes/probe.md",
        report: "abc123:.factory/spikes/probe.md",
        reportRepo: "/wt/probe",
        reportResolved: false,
        bytes: 16,
      },
    ]);
    expect(renderContextData(input)).not.toContain("fallback-secret!");
  });
});
