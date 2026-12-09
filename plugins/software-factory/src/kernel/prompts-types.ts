/** A computed include name: literal prefix and suffix around one plain variable. */
export interface ComputedPromptInclude {
  /** The include name as written, e.g. `review-{{ author }}`. */
  name: string;
  prefix: string;
  variable: string;
  suffix: string;
}

/** The prompt library a launch renders through. */

export interface PromptLibrary {
  render(fragment: string, vars: Record<string, string>): string;
  /** Variables the library supplies to every render; a caller never passes them. */
  readonly defaults: Readonly<Record<string, string>>;
  /**
   * Variables a render needs; `vars` resolves a template's computed include
   * (`prefix{{ name }}suffix`) that static analysis cannot name on its own.
   */
  placeholders(fragment: string, vars?: Record<string, string>): string[];
}
