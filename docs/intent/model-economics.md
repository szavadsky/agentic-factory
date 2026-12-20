# Model economics and focus

### Model economics and focus

- [[ctxOnly:ModelEconomics]] The cost (or subscription use) gap between frontier models (Opus, Fable, Astra) and capable implementer models (DeepSeek/Qwen Flash, Haiku, Luna, Sol on Low) is ~40–80x; sometimes there are "free" up-to-limit models. Speed also varies dramatically, sometimes 10x. For humans, even with global pay differentials, the price delta is 30%–5x (sometimes with a 10x performance delta). The factory aggressively leverages cheaper models — focused tasks, context preparation for expensive models, etc. Per call, the architect may dominate the bill.
    - Eliminate any waste — tokens, time, infra. For example, building i1–i5 wasted 44% of turns (outcome-file repair, infra); that costs more than any model choice.
    - Reported costs vary (subscriptions, subsidies, provider reports). For analysis, assume relative cost per unit of work: cheapest 0.1–1x, decent task level 2x, task escalation 20x, architect 50x. Hence rare architect involvement and focused context for tasks, where Flash-class models are very capable.
    - Yardsticks: relative cost, tokens and wall time per merged task; wasted-turn share.
- [[ctxOnly:ModelTierTaxonomy]] For design purposes:
    - **Architect** (expensive) — frontier models (Opus, Fable, Astra, Kimi); see ConfigurableArchitectFlow. Frontier grade also covers tradeoff analysis, complex review and complex debugging that task-tier agents cannot settle; escalation to the implementer tier is the first step for a task that goes wrong (see TaskEscalationAlias).
    - **Sr. Implementer/Workhorse** — focused task, code review, debugging, research, etc. Task-level models include DeepSeek v41 1017, Muse/Ember, Luna, Haiku (of limited use since the 100k-context price increase), Gemini Flash/Hydrogen.
    - **Simple** — orchestration fix-ups, explorations, context preparation, schema repair, commits, running gates, etc.
    - **KERNEL** is not a model: it is the deterministic orchestration application ("the script", KernelCore).
- [[ctxOnly:ContextAndFocus]] Context and focus are as important as model tier/diversity.
    - It is a popular belief that improvement needs a smarter model and provider diversity, and that planning needs a very smart model. That is not entirely true.
    - Smaller models are more likely to make suboptimal decisions and degrade more quickly on contradictory and/or complex context and on tradeoffs, but work quite well on a well-defined, focused task, even one of an architecture or planning nature: a smaller model can perfectly plan or define an architecture; it degrades when it has to consider call graphs and edge cases at the same time.
    - Any model, small or large — including the author's own model — can perfectly review results, even those of a larger model. The job of the smarter actor is to make sure results AND motivation are understandable to small actors.
    - Consequence: well-defined planning and review work may go to task-tier models.
- [[ctxOnly:AvoidedPatterns]] Patterns we avoid:
    - "Smart orchestrator on top" swarms — sometimes work for medium-scoped tasks, but considerable research shows they are not always cheaper than a smart model doing end-to-end. In our experience, besides burning tokens on trivial orchestration mechanics, when something goes non-trivial the orchestrator tends to take over all the work.
    - "Smart planner" — the plan sometimes gets more detailed than the code, and it assumes a smart planner can think through everything perfectly. In reality all development must be experimental and test-driven.
    - "Smart reviewer" — beneficial, but a Flash-class model with focused context does decent reviews, and the context the reviewer has to build is no different from the planner's; the review result is no different from a plan.
