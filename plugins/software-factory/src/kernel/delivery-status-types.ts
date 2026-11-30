/** One delivery-status row: the state of one deliverable intent slug. */
export interface DeliveryRow {
  slug: string;
  /** 1-based line in the file. */
  line: number;
  /** Free text naming the artifacts that satisfy the slug. */
  satisfied?: string;
  /** Plan task slugs the slug's remaining work is planned under. */
  planned: string[];
  /** Why the slug has no plan yet. */
  tbd?: string;
  /** Saga summary row: the epic carrying the slug, and its status there. */
  epic?: string;
  epicStatus?: string;
}
