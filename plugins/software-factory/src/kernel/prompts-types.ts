/** A computed include name: literal prefix and suffix around one plain variable. */
export interface ComputedPromptInclude {
  /** The include name as written, e.g. `review-{{ author }}`. */
  name: string;
  prefix: string;
  variable: string;
  suffix: string;
}

/** Variant folder selected for a role top template. */
export type PromptVariant = "initial" | "resumed" | "resumed-denovo";

/** The prompt library a launch renders through. */

export interface PromptLibrary {
  render(fragment: string, vars?: Record<string, unknown>): string;
  /**
   * Whether any layer supplies `fragment`; bare names check `initial` and
   * `messages`.
   */
  has?(fragment: string): boolean;
  /**
   * Every fragment identity the layers supply (base fragments, no addenda).
   */
  identities?(): string[];
  /**
   * Resolves a resumed fragment's identity through the layer stack, where
   * later overlays take precedence over earlier ones. Used by dry runs to
   * report what would resume without rendering anything.
   */
  resumedIdentity?(name: string): string | undefined;
  /**
   * Resolves a role top variant (`initial`, `resumed`, or `resumed-denovo`)
   * through the layer stack, falling back to `undefined` when a more specific
   * layer supplies `top/initial/<name>` or its addendum without supplying this
   * variant or its addendum.
   */
  variantIdentity?(name: string, variant: PromptVariant): string | undefined;
  /**
   * Lists the names available to resume, in overlay order so later layers
   * take precedence over earlier ones. Used by dry runs to report what would
   * resume without rendering anything.
   */
  resumedNames?(): string[];
  /**
   * Creates a child library by layering `values` over this library's defaults.
   * Layers are immutable and ordered: later values override earlier ones.
   */
  child(values: Record<string, unknown>): PromptLibrary;
  /** Variables the library supplies to every render; a caller never passes them. */
  readonly defaults: Readonly<Record<string, unknown>>;
  /**
   * Variables a render needs; `vars` resolves a template's computed include
   * (`prefix{{ name }}suffix`) that static analysis cannot name on its own.
   */
  placeholders(fragment: string, vars?: Record<string, unknown>): string[];
}

/** One overlay rank, most specific first: a mirrored prompts dir plus config text. */
export interface PromptLayer {
  dir?: string;
  /** File the layer was loaded from, when it comes from a single file. */
  sourceFile?: string;
  /** Config text by full identity, e.g. `include/rules/calibration`. */
  texts?: Record<string, string>;
  /** In-memory addendum texts by identity, in stacking order within the layer. */
  addenda?: Record<string, readonly string[]>;
  /** True for the config-overrides layer, whose texts outrank shipped templates. */
  overrides?: boolean;
  /** True for a bundled-prompt snapshot loaded once per process. */
  frozen?: boolean;
}

/** One addendum as resolved through the layer stack. */
export interface EffectiveAddendum {
  /** Fragment identity the addendum applies to. */
  identity: string;
  text: string;
  /** File the addendum text came from, when known. */
  sourceFile?: string;
  /** Index of the layer that supplied the addendum, when known. */
  layerIndex?: number;
}

/** A fragment as resolved through the layer stack, with its effective addenda. */
export interface EffectiveFragment {
  /** The fragment's full identity. */
  identity: string;
  /** The winning layer's text for the fragment, when any layer supplies one. */
  text?: string;
  /** File the fragment text came from, when known. */
  sourceFile?: string;
  /** Index of the layer that supplied the fragment text, when known. */
  layerIndex?: number;
  /** Addenda resolved through the layer stack, in stacking order. */
  addenda: EffectiveAddendum[];
}
