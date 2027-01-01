import parseSpdx, { type SpdxAstNode } from "spdx-expression-parse";
import type { AdjudicationFailureUnit } from "./gate-adjudication-types.js";

/** Forbidden-failure detection scoped to one failure unit of a red gate. */

const FORBIDDEN_IMPORT =
  /\b(?:no[- ]?restricted[- ]?imports?|forbidden[- ]imports?|restricted[- ](?:imports?|paths?)|noImportCycles|prohibited[- ]imports?|disallowed[- ]imports?|derive purity lint)\b/i;

/**
 * DependencyLicensing's forbidden license classes: GPL/AGPL/SSPL,
 * source-available and proprietary. LGPL, MPL and EPL are allowed
 * weak-copyleft classes and do not match.
 */
const FORBIDDEN_LICENSE =
  /(?<![a-z])(?:gpl|agpl|sspl)|gnu[- ](?:affero[- ])?general[- ]public[- ]license|server[- ]side[- ]public[- ]license|business[- ]source[- ]license|source[- ]available|proprietary|unlicensed|commons[- ]clause|polyform|elastic|(?:busl|bsl)(?![- ]?1\.0\b)/i;

const LICENSE_LINT_MARK = /\bdependency license lint:|\blicen[cs]e\s+["'`]/i;
const QUOTED_TEXT = /"([^"]+)"|'([^']+)'|`([^`]+)`/g;

function licenseExpressions(text: string): string[] {
  if (!LICENSE_LINT_MARK.test(text)) return [];
  return [...text.matchAll(QUOTED_TEXT)]
    .map((match) => match[1] ?? match[2] ?? match[3] ?? "")
    .filter((expression) => expression.length > 0);
}

function isForbiddenNode(node: SpdxAstNode): boolean {
  if ("license" in node) return FORBIDDEN_LICENSE.test(node.license);
  if (node.conjunction === "and") {
    return isForbiddenNode(node.left) || isForbiddenNode(node.right);
  }
  return isForbiddenNode(node.left) && isForbiddenNode(node.right);
}

interface TextExpressionState {
  tokens: string[];
  index: number;
}

function textPeek(state: TextExpressionState): string | undefined {
  return state.tokens[state.index];
}

function parseTextOr(state: TextExpressionState): boolean {
  let result = parseTextAnd(state);
  while (textPeek(state)?.toUpperCase() === "OR") {
    state.index++;
    result = result && parseTextAnd(state);
  }
  return result;
}

function parseTextAnd(state: TextExpressionState): boolean {
  let result = parseTextFactor(state);
  while (textPeek(state)?.toUpperCase() === "AND") {
    state.index++;
    result = result || parseTextFactor(state);
  }
  return result;
}

function skipTextException(state: TextExpressionState): void {
  if (textPeek(state)?.toUpperCase() !== "WITH") return;
  state.index++;
  const next = textPeek(state);
  if (
    next !== undefined &&
    next !== ")" &&
    next.toUpperCase() !== "AND" &&
    next.toUpperCase() !== "OR"
  ) {
    state.index++;
  }
}

function parseTextFactor(state: TextExpressionState): boolean {
  if (textPeek(state) === "(") {
    state.index++;
    const result = parseTextOr(state);
    if (textPeek(state) === ")") state.index++;
    while (textPeek(state)?.toUpperCase() === "WITH") {
      skipTextException(state);
    }
    return result;
  }
  const words: string[] = [];
  while (state.index < state.tokens.length) {
    const token = state.tokens[state.index] as string;
    if (
      token === "(" ||
      token === ")" ||
      token.toUpperCase() === "AND" ||
      token.toUpperCase() === "OR"
    ) {
      break;
    }
    if (token.toUpperCase() === "WITH") {
      skipTextException(state);
      continue;
    }
    words.push(token);
    state.index++;
  }
  return FORBIDDEN_LICENSE.test(words.join(" "));
}

function isForbiddenTextExpression(expression: string): boolean {
  const state: TextExpressionState = {
    tokens: expression.match(/\(|\)|[^\s()]+/g) ?? [],
    index: 0,
  };
  return parseTextOr(state);
}

function isForbiddenExpression(expression: string): boolean {
  try {
    return isForbiddenNode(parseSpdx(expression));
  } catch {
    // Non-SPDX text (GPLv3, "Business Source License", ...) classifies lexically.
    return isForbiddenTextExpression(expression);
  }
}

function isForbiddenLicense(texts: readonly string[]): boolean {
  return texts.some((text) =>
    licenseExpressions(text).some((expression) =>
      isForbiddenExpression(expression),
    ),
  );
}

/** Whether this failure unit names a forbidden import, purity breach or license class. */
export function isForbiddenFailureUnit(unit: AdjudicationFailureUnit): boolean {
  return (
    unit.texts.some((text) => FORBIDDEN_IMPORT.test(text)) ||
    isForbiddenLicense(unit.texts)
  );
}
