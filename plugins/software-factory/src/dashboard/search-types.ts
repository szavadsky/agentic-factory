/** Public types of the shared dashboard search grammar. */

/** A compiled regular expression expression in a query. */
export type QueryClause =
  | { kind: "field"; field: string; value: string }
  | { kind: "field_regex"; field: string; regex: RegExp }
  | { kind: "text"; text: string }
  | { kind: "regex"; regex: RegExp };

/** A parsed query: clauses are ANDed, an empty query matches every item. */
export interface ParsedQuery {
  clauses: QueryClause[];
}
