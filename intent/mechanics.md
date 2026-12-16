# Mechanics

## Mechanics

- [[ctxOnly:LoopCausesRationale]] Over-prescription and mechanical checks on agent output (e.g. which files changed) create loops and no value. A turn is judged by what the agent delivers, the gates and the review; a check on agent output stays only on evidence that it prevents real defects. What we do not want, e.g.: an early build required the architect to name every file and LOC change per task, and parked a task deterministically when its diff did not match.
- [[StructuredOutputChannels]] Start with prompts and validation commands: a complete working example of the output, with the alternative, in the prompt. If friction stays: the outcome as a YAML block in the final message, the harness's native structured output where available, or a tool/MCP exposed through ACP.
