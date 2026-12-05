import { describe, expect, it } from "bun:test";
import { extractSection } from "../../src/kernel/section.js";

describe("extractSection", () => {
  it("returns the body between the heading and the next ## heading", () => {
    const text = [
      "# Title",
      "",
      "## Alpha",
      "- one",
      "",
      "## Beta",
      "- two",
      "",
    ].join("\n");
    expect(extractSection(text, "## Alpha")).toEqual(["- one", ""]);
    expect(extractSection(text, "## Beta")).toEqual(["- two", ""]);
  });

  it("returns undefined when the heading is missing", () => {
    expect(
      extractSection("# Title\n\n## Alpha\n- one\n", "## Beta"),
    ).toBeUndefined();
    expect(extractSection("", "## Alpha")).toBeUndefined();
  });

  it("reads the last section to the end of text", () => {
    expect(extractSection("## Alpha\n- one\n- two", "## Alpha")).toEqual([
      "- one",
      "- two",
    ]);
    expect(extractSection("## Alpha\n- one\n- two\n", "## Alpha")).toEqual([
      "- one",
      "- two",
      "",
    ]);
  });

  it("splits CRLF and matches padded headings", () => {
    const text = "## Alpha\r\n- one\r\n\r\n## Beta\r\n- two\r\n";
    expect(extractSection(text, "## Alpha")).toEqual(["- one", ""]);
    expect(extractSection(text, "## Beta")).toEqual(["- two", ""]);
    expect(extractSection("  ## Alpha  \n- one\n", "## Alpha")).toEqual([
      "- one",
      "",
    ]);
  });

  it("keeps deeper ### headings inside the section", () => {
    const text = ["## Alpha", "- one", "### Detail", "- two", "## Beta"].join(
      "\n",
    );
    expect(extractSection(text, "## Alpha")).toEqual([
      "- one",
      "### Detail",
      "- two",
    ]);
  });

  it("returns blank lines for an empty section and leaves emptiness to the caller", () => {
    expect(extractSection("## Waste\n\n## Metrics\n", "## Waste")).toEqual([
      "",
    ]);
  });
});
