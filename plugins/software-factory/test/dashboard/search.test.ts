import { describe, expect, it } from "bun:test";
import {
  QueryError,
  filterItems,
  matchesQuery,
  parseQuery,
} from "../../src/dashboard/search.js";

const item = {
  slug: "dashboard-views",
  title: "Read-only dashboard views",
  status: "merged",
  round: 2,
  tags: ["server", "views"],
  record: { outcome: { status: "done", summary: "views work" } },
};

const pathItem = {
  url: "https://example.com/x",
  path: "/tmp/foo",
  drive: "C:/x",
};

describe("dashboard query grammar", () => {
  it("matches free text case-insensitively against individual field values", () => {
    expect(filterItems([item], "DASHBOARD")).toEqual([item]);
    expect(filterItems([item], "read-only")).toEqual([item]);
    expect(filterItems([item], "dashboard views")).toEqual([item]);
    expect(filterItems([item], '"read-only dashboard"')).toEqual([item]);
    expect(filterItems([item], "dashboardviews")).toEqual([]);
  });

  it("does not match across separate field values", () => {
    const split = { slug: "alpha", title: "beta" };
    expect(filterItems([split], "alphabeta")).toEqual([]);
    expect(filterItems([split], '"alpha beta"')).toEqual([]);
  });

  it("filters by exact field value across nested fields, arrays and scalars", () => {
    expect(filterItems([item], "slug:dashboard-views")).toEqual([item]);
    expect(filterItems([item], "slug:DASHBOARD-VIEWS")).toEqual([item]);
    expect(filterItems([item], "slug=dashboard-views")).toEqual([item]);
    expect(filterItems([item], "slug:dashboard")).toEqual([]);
    expect(filterItems([item], "tags:views")).toEqual([item]);
    expect(filterItems([item], "round:2")).toEqual([item]);
    expect(filterItems([item], "record.outcome.status:done")).toEqual([item]);
    expect(filterItems([item], 'record.outcome.summary:"views work"')).toEqual([
      item,
    ]);
  });

  it("filters by iteration metrics field", () => {
    const iteration = { metrics: { usage: { costUsd: 0.5 } } };
    expect(filterItems([iteration], "metrics.usage.costUsd:0.5")).toEqual([
      iteration,
    ]);
    expect(filterItems([iteration], "metrics.usage.costUsd:0.6")).toEqual([]);
  });

  it("evaluates regular expressions against each field value separately", () => {
    expect(filterItems([item], "/^dashboard-views$/")).toEqual([item]);
    expect(filterItems([item], "/^dashboard/")).toEqual([item]);
    expect(filterItems([item], "/^view$/")).toEqual([]);
    // A concatenated haystack would not be anchored to any single field.
    expect(
      filterItems([item], "/^dashboard-views Read-only dashboard views$/"),
    ).toEqual([]);
    expect(filterItems([item], "slug:/^dashboard-(server|views)$/")).toEqual([
      item,
    ]);
    expect(filterItems([item], "tags:/^vi/")).toEqual([item]);
    expect(filterItems([item], "slug:/^server$/")).toEqual([]);
    expect(filterItems([item], "/DASHBOARD/")).toEqual([item]);
    expect(filterItems([item], "/DASHBOARD/m")).toEqual([]);
  });

  it("accepts URLs, rooted paths, drive paths and field path values", () => {
    const queries = [
      "https://example.com/x",
      "/tmp/foo",
      "C:/x",
      "url:https://example.com/x",
      "path:/tmp/foo",
      "drive:C:/x",
    ];
    for (const query of queries) {
      expect(() => parseQuery(query)).not.toThrow();
      expect(() => filterItems([pathItem], query)).not.toThrow();
    }
    expect(filterItems([pathItem], "/tmp/foo")).toEqual([pathItem]);
    expect(filterItems([pathItem], "url:https://example.com/x")).toEqual([
      pathItem,
    ]);
    expect(filterItems([pathItem], "path:/tmp/foo")).toEqual([pathItem]);
    expect(filterItems([pathItem], "drive:C:/x")).toEqual([pathItem]);
    expect(() => parseQuery("/unclosed")).toThrow(QueryError);
    expect(() => parseQuery("/(/")).toThrow(QueryError);
    expect(() => parseQuery("/foo/zz")).toThrow(QueryError);
    expect(() => filterItems([pathItem], "slug:/[/")).toThrow(QueryError);
  });

  it("parses regex literals containing escaped slashes before path heuristics", () => {
    const clauseKinds = (query: string): string[] =>
      parseQuery(query).clauses.map((clause) => clause.kind);

    const regexQueries = [
      "/\\/tmp\\/foo/",
      "/tmp\\/foo/",
      "/a\\/b/i",
      "/\\/tmp\\/foo/i",
    ];
    for (const query of regexQueries) {
      expect(clauseKinds(query)).toEqual(["regex"]);
      expect(() => filterItems([pathItem], query)).not.toThrow();
    }

    const fieldRegexQueries = ["path:/\\/tmp\\/foo/", "path:/^\\/tmp\\/foo$/"];
    for (const query of fieldRegexQueries) {
      expect(clauseKinds(query)).toEqual(["field_regex"]);
      expect(() => filterItems([pathItem], query)).not.toThrow();
    }

    expect(filterItems([pathItem], "/\\/tmp\\/foo/")).toEqual([pathItem]);
    expect(filterItems([pathItem], "/tmp\\/foo/")).toEqual([pathItem]);
    expect(filterItems([pathItem], "/\\/tmp\\/foo/i")).toEqual([pathItem]);
    expect(filterItems([{ path: "/TMP/FOO" }], "/\\/tmp\\/foo/i")).toEqual([
      { path: "/TMP/FOO" },
    ]);
    expect(filterItems([{ path: "/A/B" }], "/a\\/b/i")).toEqual([
      { path: "/A/B" },
    ]);
    expect(filterItems([pathItem], "path:/\\/tmp\\/foo/")).toEqual([pathItem]);
    expect(filterItems([pathItem], "path:/^\\/tmp\\/foo$/")).toEqual([
      pathItem,
    ]);
    expect(filterItems([pathItem], "/\\/tmp\\/bar/")).toEqual([]);
    expect(
      filterItems([{ path: "/tmp/foo/bar" }], "path:/^\\/tmp\\/foo$/"),
    ).toEqual([]);

    expect(() => parseQuery("/\\/tmp\\/foo")).toThrow(QueryError);
    expect(() => parseQuery("/\\/tmp\\/foo/zz")).toThrow(QueryError);
    expect(() => parseQuery("path:/\\/tmp\\/foo")).toThrow(QueryError);
    expect(() => parseQuery("path:/\\/tmp\\/foo/zz")).toThrow(QueryError);
    expect(() => filterItems([pathItem], "slug:/\\/tmp\\/foo/zz")).toThrow(
      QueryError,
    );
  });

  it("ands clauses and reports malformed expressions", () => {
    expect(filterItems([item], "status:merged slug:/^dashboard-/")).toEqual([
      item,
    ]);
    expect(filterItems([item], "status:merged slug:/^other/")).toEqual([]);
    expect(matchesQuery(item, parseQuery(""))).toBe(true);
    expect(() => parseQuery("/unclosed")).toThrow(QueryError);
    expect(() => parseQuery("/(/")).toThrow(QueryError);
    expect(() => parseQuery("/foo/zz")).toThrow(QueryError);
    expect(() => parseQuery('"unclosed')).toThrow(QueryError);
    expect(() => filterItems([item], "slug:/[/")).toThrow(QueryError);
  });

  it("keeps input order and returns all items for an empty query", () => {
    const items = [{ slug: "b" }, { slug: "a" }];
    expect(filterItems(items, "")).toEqual(items);
    expect(filterItems(items, "slug:b")).toEqual([{ slug: "b" }]);
  });
});
