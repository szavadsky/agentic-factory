# Loop-based optimization

Loop-based goals (speedups, throughput, cache, memory) run entirely on the shipped `spike`, `development` and `trivial` types and the standard boundary iteration loop, with no new configuration keys or custom flows.

- **Candidate spikes (`type: spike`)**: for multiple or uncertain approaches (e.g. SIMD vs arena allocation vs lock-free buffers), the architect plans parallel spikes. Each runs in its own worktree on the researcher alias, benchmarks or prototypes its hypothesis against the measurement commands in `repo.gates`, and commits quantitative findings and trade-offs to `.factory/spikes/<slug>.md`. Spikes finish without merging (`kind: spike`), so unselected explorations leave no code diff or dead scaffolding in history.
- **Architect selection**: at the boundary, the architect consult reads the context pack's committed spike reports (via `spikeFinding`), compares the benchmark measurements to baseline, selects the winner, and rejects unviable or high-risk candidates.
- **Implementation (`type: development`)**: the architect schedules tasks for the chosen approaches and the PM derives them. They run in worktrees under the `implement-review` flow, verify performance against target gates, and pass QA and review before merging.
- **Cleanup**: merged waves often deprecate legacy code paths, scalar fallbacks, temporary fixtures or transitional profiling hooks. The architect schedules their removal in the next iteration as standard `development` (or `trivial`) tasks, never inside the optimization tasks, since isolated worktrees cannot predict concurrent wave changes.
- **Convergence**: each boundary repeats the cycle (characterize updated baselines, test candidate variations, merge winners, clean transitional debt) until the architect verifies targets are met and declares the goal done.

See [config.md](config.md) for the task types and flows these goals use.
