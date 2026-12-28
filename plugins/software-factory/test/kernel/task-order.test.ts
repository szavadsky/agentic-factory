import { describe, expect, it } from "bun:test";
import { materialHash } from "../../src/kernel/task-material.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import { TEXT } from "./tasks-fixtures.js";

describe("task frontmatter order field", () => {
  it("parses an optional finite order field, preserves zero, and keeps materialHash stable", () => {
    for (const value of [0, -2, 1.5, 10]) {
      const withOrder = TEXT.replace(
        "source: Milestone auth / refresh",
        `source: Milestone auth / refresh\norder: ${value}`,
      );
      const parsed = parseTaskFile(withOrder, "auth.token-refresh");
      expect(parsed.order).toBe(value);
      const rendered = renderTaskFile(parsed);
      expect(rendered).toContain(`order: ${value}`);
      expect(parseTaskFile(rendered, parsed.slug).order).toBe(value);
      expect(materialHash({ ...parsed, order: 99 })).toBe(materialHash(parsed));
    }
    const withoutOrder = parseTaskFile(TEXT, "auth.token-refresh");
    expect(withoutOrder.order).toBeUndefined();
    expect(renderTaskFile(withoutOrder)).not.toContain("order:");
  });

  it("rejects non-finite and non-numeric order values", () => {
    for (const raw of ["soon", ".inf", "-.inf", ".nan", "[1]"]) {
      const bad = TEXT.replace(
        "source: Milestone auth / refresh",
        `source: Milestone auth / refresh\norder: ${raw}`,
      );
      expect(() => parseTaskFile(bad, "auth.token-refresh")).toThrow(
        'frontmatter "order" must be a finite number',
      );
    }
  });
});
