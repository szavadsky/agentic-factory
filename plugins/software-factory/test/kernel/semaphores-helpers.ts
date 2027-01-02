/** The one implement turn a fact-find task runs, with the step's semaphore. */
export function oneStepFlow(
  stepSemaphores: readonly string[],
): Record<string, unknown> {
  return {
    flows: {
      "fact-find": {
        steps: [
          {
            id: "implement",
            prompt: "implementer",
            alias: "researcher",
            schema: "general",
            semaphores: [...stepSemaphores],
            unfinishedPrompt: "unfinished-turn",
          },
        ],
      },
    },
  };
}
