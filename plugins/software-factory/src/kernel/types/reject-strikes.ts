/** The review-reject strike budget's shared shapes. */

/**
 * What one strike count is scoped to: the current record's own revision, slug
 * and step. `throughSeq` bounds the reducer's owned window to the prefix the
 * loop has reduced; settle omits it since prior plus current already is one.
 */
export interface RejectStrikeScope {
  revision: number;
  slug: string | undefined;
  step: string;
  throughSeq?: number;
}
