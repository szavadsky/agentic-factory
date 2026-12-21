# Vision

## High-level intent

- [[ctxOnly:HighLevelVision]] Modern harnesses deliver a decent story (several hundred lines of code). The agentic software factory is an orchestration framework on top of harnesses that delivers up to a saga (an entire product) or a major refactoring — token-efficient, slop-free, steerable, observable, autonomous, harness agnostic. One goal may span many epics and tens of tasks per iteration, across multiple resumable iterations; no size ceiling.
    - Stop in the middle, relaunch — it keeps going; avoid duplicate work and preserve token economics.
    - Automatically scales from "trivial" to "task" to "epic" to "saga".
- [[DomainAgnosticFlows]] Configurable for different flows and project types:
    - software delivery: stack, testing and build framework agnostic;
    - silicon and industrial design;
    - deep research;
    - loop-based optimization — e.g. the architect selects the most promising directions to try, the PM creates tasks to research and implement approaches; they are merged; the architect decides what to do next, including pruning unpromising tasks.
    - Every flow assumes committed artifacts, git worktrees and shell scripts for deterministic checks. The minimum common denominator for a check is a shell script — its exit code and log alone; no JUnit or runner-specific format required. Runner-specific parsers (pytest, jest, JUnit, …) may stay in the kernel as optional helpers. For project types other than software delivery this is a design constraint — nothing software-specific is required by the kernel — demonstrated by review; no presets or runs required.
