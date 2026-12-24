/** Public shapes of the prompt contract check and its dry-run inventory. */

import type { PromptLayer, PromptLibrary } from "./prompts-types.js";

/** Where a top-level template lives in the mirrored prompt tree. */
export type PromptTopVariant =
  "initial" | "resumed" | "resumed-denovo" | "message";

/** Rule ids a prompt-contract finding carries. */
export type PromptContractRule =
  | "addendum"
  | "budget"
  | "definitions-block"
  | "field-bijection"
  | "hydration"
  | "include-variable"
  | "orphan-include"
  | "prefix"
  | "registry"
  | "schema-reference"
  | "syntax"
  | "tone"
  | "top-shape"
  | "undefined-name";

/** One contract violation, attributed to a layer file. */
export interface PromptContractFinding {
  /** Layer file the finding belongs to (absolute or display path). */
  file: string;
  rule: PromptContractRule;
  message: string;
  /** Fragment identity the finding concerns, when any. */
  identity?: string;
  /** Set on dead include fragment findings. */
  unreferenced?: boolean;
  /** Set by config preflight findings, which warn at launch. */
  scope?: "prompt-contract";
}

/** One top-level template's declared variable entry. */
export interface PromptDefinition {
  name: string;
  /** Definition text on the right of `=`. */
  expression: string;
  /** Literal or `default:` fallback value, when one is declared. */
  default?: string;
}

/** One top-level template's contract summary. */
export interface TopContract {
  identity: string;
  variant: PromptTopVariant;
  agent: string;
  declarations: PromptDefinition[];
  /** Every fragment identity the top's include graph reaches, itself first. */
  chain: string[];
  /** Variable names the top's inventory lists. */
  variables: string[];
}

/** One include fragment's contract summary. */
export interface IncludeContract {
  identity: string;
  /** Top-level roots whose include graph reaches this include. */
  chains: string[];
  /** Variable names defined by every chain reaching the include. */
  intersection: string[];
  /** Variable names defined by at least one chain reaching the include. */
  superset: string[];
  /** Variable names the include text references. */
  variables: string[];
  /** Variables every reference to which sits inside a defined guard. */
  guarded: string[];
}

/** Everything a contract analysis reports. */
export interface PromptContractAnalysis {
  tops: TopContract[];
  includes: IncludeContract[];
  findings: PromptContractFinding[];
}

/** One guarded variable region spanning offsets in a fragment. */
export interface GuardRegion {
  name: string;
  start: number;
  end: number;
}

/** One Liquid tag or output span in a fragment. */
export interface LiquidSpan {
  start: number;
  end: number;
  text: string;
}

/** The text of `include/<name>`, undefined when no layer supplies it. */
export type IncludeResolver = (name: string) => string | undefined;

/** Parsed definitions block of one fragment. */
export interface DefinitionsParse {
  /** Offset the definitions block starts at, when present. */
  start?: number;
  /** Text before the definitions block start. */
  prefix: string;
  /** Inner content of the definitions block with include lines expanded, when present. */
  content?: string;
  /** Declarations in block order. */
  declarations: PromptDefinition[];
  /** Identities of the include fragments its include lines pull in, nested ones too. */
  includes: string[];
  /** Identities of include items no layer supplies. */
  missing: string[];
  /** Structural problems with the block itself. */
  problems: string[];
}

/** One computed include pattern found in a fragment. */
export interface ComputedIncludeEdge {
  variable: string;
  prefix: string;
  suffix: string;
  /** Candidate include identities the pattern matches, sorted. */
  candidates: string[];
  /** Values the variable takes for those candidates, sorted. */
  values: string[];
}

/** Effective addendum as attached to a fragment. */
export interface FragmentAddendum {
  text: string;
  sourceFile?: string;
  layerIndex?: number;
}

/** One include problem found in a fragment. */
export interface FragmentIncludeProblem {
  message: string;
  sourceFile?: string;
}

/** One effective fragment with its parsed contract facts. */
export interface PromptFragmentInfo {
  identity: string;
  kind: "top" | "include" | "field" | "other";
  variant?: PromptTopVariant;
  agent?: string;
  /** Effective text: base plus stacked addenda. */
  text: string;
  /** Base text without addenda. */
  base: string;
  /** File supplying the base text, when known. */
  sourceFile?: string;
  addenda: FragmentAddendum[];
  definitions: DefinitionsParse;
  /** Liquid parse error in the body text. */
  syntaxError?: string;
  syntaxSource?: string;
  /** Liquid parse error in the definitions block content. */
  definitionSyntaxError?: string;
  /** All variables referenced anywhere in the effective text. */
  variables: string[];
  /** Variables referenced outside the definitions block. */
  bodyVariables: string[];
  /** Variables referenced inside the definitions block. */
  definitionVariables: string[];
  /** Variables every reference to which is guarded by a defined check. */
  guarded: string[];
  /** Body literal and computed include targets for the contract chain. */
  includes: string[];
  /** Literal include identities named anywhere in the effective text. */
  literalIncludes: string[];
  /** Computed include edges in the body. */
  computed: ComputedIncludeEdge[];
  /** Computed include edges named anywhere in the effective text. */
  textComputed: ComputedIncludeEdge[];
  includeProblems: FragmentIncludeProblem[];
  /** Variables a render may omit: guarded anywhere or carrying a default. */
  optional: string[];
  /** Literal include identities the effective text names that no layer supplies. */
  missingIncludes: string[];
}

/** The full model built over a layer stack. */
export interface PromptContractModel {
  fragments: Map<string, PromptFragmentInfo>;
  roots: string[];
  /** Root identity to closure of reachable fragment identities (root first). */
  chains: Map<string, string[]>;
  /** Root identity to variable names its chain defines. */
  defined: Map<string, ReadonlySet<string>>;
  tops: TopContract[];
  includes: IncludeContract[];
}

/** Options for building the contract model without running rule checks. */
export interface PromptContractModelOptions {
  layers: readonly PromptLayer[];
  /** Library built over the same layers; its cached model is reused. */
  library?: PromptLibrary;
}

/** Options for one prompt-contract check over an effective layer stack. */
export interface PromptContractOptions {
  /** Effective layers, most specific first. */
  layers: readonly PromptLayer[];
  /** Library built over the same layers. */
  library: PromptLibrary;
  /** Sample values substituted for registry variables; defaults to each sample. */
  samples?: Readonly<Record<string, unknown>>;
  /** Variant byte budgets; omitted skips budget checks. */
  budgets?: Readonly<Record<string, number>>;
  /** Shipped layers alone; an over-budget finding then names the overlay's share. */
  shippedLayers?: readonly PromptLayer[];
  /** Report a top variant with no budget entry as a finding. */
  requireBudgets?: boolean;
  /** Artifact-body variables the hydration rule rejects. */
  artifactVars?: Readonly<Record<string, string>>;
  /** Backticked upper-case literals that are not short names, such as `TODO`. */
  literalNames?: ReadonlySet<string>;
  /** Include registry hygiene checks (shipped gate). */
  checkRegistry?: boolean;
  /** Root whose config/src/test reference template names for liveness. */
  referenceRoot?: string;
  /** Extra fragment identities treated as live roots. */
  extraRoots?: readonly string[];
  /** Maps an absolute attribution path to its display form. */
  displayFile?: (file: string) => string;
}
