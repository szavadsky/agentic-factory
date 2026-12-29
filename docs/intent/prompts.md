# Prompts

### Prompts

- [[PromptTemplatingEngine]] Prompts are assembled from shared fragments and single-definition templates — never copy-pasted — with a well-established templating engine, not DIY (LiquidJS, Eta or Nunjucks). Single definition extends to what prompts say about the kernel and config: output shapes, task-file fields, and flow and alias names are rendered from the kernel schemas and the factory config, never retyped in prompt text. Templating is documented with examples, and may be conditional on the harness and on which agents are switched on (see ArchitectureRoleAllocation).
- [[PromptOverlay]] Every prompt the kernel sends — main prompts and every follow-up: reminders, resume, repair, last-call and rescue asks — is built from template files; no prompt text is hardcoded in the kernel. Templates live in `prompts/top/initial/` (turn-opening prompts for a fresh session), `prompts/top/resumed/` (optional smaller turn-opening variant sent when the kernel resumes the role's existing, possibly compacted session; falls back to the initial one when absent), `prompts/top/resumed-denovo/` (turn-opening variant sent when session context was not loaded — incompatible harness change or error recovery; falls back to the initial one when absent), `prompts/top/messages/` (every other kernel-rendered text) and `prompts/include/<topic>/` (partials); config and kernel name top prompts by bare name, and every overlay layer mirrors the tree. Any of these files can be overlaid, per file, from any config layer (the most specific wins: local over repo over factory over shipped), by full replacement (same path, more specific layer) and/or an addendum (`<file>.addendum.md`) appended at its end or at a `{% addendum %}` marker; addenda stack across layers at or above the replacing layer. Policy text (clean code, repo rules, interaction rules, calibration) lives in its own partial so a repo extends it without replacing it. A documented CLI renders all prompts for a given config, follow-ups and reminders included, so the user can inspect them.
- [[PromptContractTop]] For top-level prompts, the kernel provides a documented way to render them with certain variable values or defaults — create a template showing all valid variable names in this top-level file.
- [[PromptContractInclude]] For an include file (built-in or custom, from a custom overlay), the kernel provides a way to identify the include graph (and purge unused) and all variable names known to it (both intersection and superset). A variable may be used as `{% if defined(X) %}` (and possibly to check its value), but it must be defined in at least one top-level inclusion chain to be valid.

#### Prompts and task presentation to agents
- [[AgentPromptsPerLaunch]] As applicable, each agent has a top-level template prompt in the folder P=`plugins/software-factory/prompts/top`, where P/initial/{agentname}.md is the prompt given to the agent when launched for the first time, P/resumed/{agentname}.md when called again (session context loaded), P/resumed-denovo/{agentname}.md when session context was not loaded, and P/messages are follow-up messages in the same turn (missed output, etc.).
- [[RenderNotProse]] A prompt shall have zero launch-cause conditional prose: no "if you have been launched to resolve a git issue" — instead a template variable / kernel follow-up message: "Resolve ISSUE, work exclusively in worktree W." The rest of the prompt: ISSUE=..., W=...
- [[PrefixFriendliness]] Initial and resumed-denovo prompts MUST be prefix-friendly, with all static text first, including short/single-letter variables used forward, and then definitions at the end.
- [[ReferenceToTaskFile]] When the actual task/goal (significant variable content) needs to be presented to an agent, it must be given by reference (rendering, e.g. TASKFILE='absolutepath', GOALFILE, etc.), not injected into the prompt.
- [[NoHydration]] Prompt rendering shall never hydrate (send variable context as a user message); use references to files that must survive until the agent is finally retired (task closed). If one changes (e.g. plan, task outcome, etc.), the follow-up prompt must include a link to the rendered diff.
- [[FolderPerAgentTurn]] Each agentic launch (initial or resume) has a folder created idempotently, with the task description, pointers to relevant files, worktrees, commit hashes, and output schema. It is the kernel's role to prepare the content of this folder and reclaim it once the agent has finished. A resume shall get the folder at exactly the same path as before, but its content must be prepared idempotently, due to possible factory restarts/cleanups.
    - The folder is inside the agent's working directory and excluded from git, so everything a turn must read or write is reachable with the harness's own file tools under default permissions. The kernel copies the outcome into its records after the turn.

#### Prompt shape
- [[PromptForModern]] Minimum, toned-down prompt (no ALL CAPITALS, no "must", "critical"):
    - what shall be produced;
    - non-standard environment (e.g. command to validate output, run gates - pointer to infra report);
    - what shall be considered (specific files).

##### Structured output prompt shape
- [[YamlSchemaWithDescription]] Each agent that needs to output or edit a structured file (YAML, JSON, frontmatter, etc.) must get an invocation-specific (without n/a fields or enum values), flat JSON schema as a YAML file in the folder, plus a validation command to check the expected output. It shall include descriptions.
    - [[DescriptionInSchemaIsSourceOfTruth]] Descriptions in the YAML file representing the schema shall be sufficient and NEVER duplicated in prompt prose.
    - [[Zodv4IsSourceOfTruth]] For kernel "demarcation" structured output, the kernel's Zod v4 code is the source of truth. Descriptions (per field, however small) are separate templatable include files in `plugins/software-factory/prompts/include/fields/{schemaname}/{fieldname}.md`. No description/prose anywhere else.

##### md is output [[MarkdownOutputShape]]
- When md is output (architect), the output shape/sections, with semantically compressed, minimum prose on what to put in the section.

#### Prompt content
- [[NoUselessCeremony]] All agents, especially the architect, focus on technical work. All agents involved in task definitions and acceptance (architect, second opinion, task reviewers, implementers, code reviewers) shall get a reminder. Agents create and deliver work under git, with named artefacts. Reviewers/QAs are not to demand a burden of proof.
- [[PromptDebloatCompliance]] All prompts shall be semantically compressed: no filler, no repeats, no restatement of the output schema in prose, no useless "you are", "make no mistakes". What to do (e.g. for a reviewer: validate the commit against the base for correctness, lean code, resolve concerns), the output shape, assumptions, how.
