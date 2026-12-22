# Sandbox, OS and artifacts

### Sandbox and OS

- [[ProcessSandbox]] A sandbox is optional isolation the operator configures: one opaque process wrapper for the whole run (e.g. bwrap, sandbox-exec), off by default, self-build included. No kernel feature depends on it, and the kernel adds no containment of its own. When configured, its binary must be present.
- [[MultiOS]] Linux, macOS and native Windows are supported. OS-specific calls (process tree and liveness, sandbox wrapper, shell) live behind one small interface with one implementation per OS; nothing else checks the platform. The suite runs on Linux with and without bwrap, on macOS (sandbox-exec) when a Mac is available, and on native Windows.
- [[ProcessSeamCleanup]] After each process seam (harness turn, gate or test run), the kernel cleans up remaining processes it started — no strays accumulate across turns or launches.

### Orchestration artifacts

- [[ArtifactStorageBackends]] Storage is an interface. Backends: plain folder (gitignored under the repo, or outside it), separate GitHub repo, same-repo folder — all built and tested.
- [[ArtifactRetentionAndCherryPick]] Never commit sessions/logs or raw agent inputs/outputs.
    - Code changes may sit on an unmerged branch; orchestration artifacts stored in the same repo are merged/cherry-picked ASAP. Artifacts stored separately need no cherry-pick.
    - One artifact, one canonical location: the file structure never copies the same file over and over into multiple dirs.
