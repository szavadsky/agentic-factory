/** Public shapes for the kernel's field description files. */

/** A kernel schema family whose field prose lives in prompt include files. */
export type FieldSchemaFamily =
  keyof typeof import("./field-descriptions.js").FIELD_SCHEMA_FAMILIES;

/** One field file present in the effective prompt layers. */
export interface FieldFileEntry {
  family: string;
  field: string;
  /** The `.md` file identity under `prompts/`, e.g. `include/fields/task/slug.md`. */
  file: string;
}

/** The field files a prompt layer stack supplies and renders. */
export interface FieldDescriptionSource {
  /** Every field file identity the layers supply, sorted by file. */
  entries(): readonly FieldFileEntry[];
  /**
   * Rendered description, or undefined when no layer supplies the file. The
   * file reads `offered`, the values the field's enum accepts here.
   */
  render(
    family: string,
    field: string,
    offered?: readonly string[],
  ): string | undefined;
}

/** An enum field as one narrowed schema offers it. */
export interface NarrowedFieldOffer {
  family: FieldSchemaFamily;
  field: string;
  offered: readonly string[];
  /** Values the field declares elsewhere that this schema does not accept. */
  refused: readonly string[];
}
