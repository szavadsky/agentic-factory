import type { PromptLibrary } from "../../src/kernel/prompts.js";

export interface RenderedPrompt {
  fragment: string;
  text: string;
}

/** Wraps a prompt library to record each render, including child scopes. */
export function recordPromptRenders(
  library: PromptLibrary,
  rendered: RenderedPrompt[],
): PromptLibrary {
  return {
    ...library,
    render(fragment, vars) {
      const text = library.render(fragment, vars);
      rendered.push({ fragment, text });
      return text;
    },
    child(values) {
      return recordPromptRenders(library.child(values), rendered);
    },
  };
}

/** The text of the latest recorded render of `fragment`; throws when none was. */
export function lastRender(
  rendered: readonly RenderedPrompt[],
  fragment: string,
): string {
  const entry = rendered.findLast((item) => item.fragment === fragment);
  if (!entry) throw new Error(`no render of ${fragment}`);
  return entry.text;
}
