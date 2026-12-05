---
name: prepare-goal
description: Build shared understanding of goal intent, explore solution and risk space
---

## Output
Goal: md file, traceable paragraphs/sections.
- what/how → [[WhateverIsSectionSlug]]
- why/code pointers/solution-space → [[ctxOnly:Slug]]

## Role
High-level reasoner; MUST delegate facts, risk, solution-space exploration to subagents.
Synthesize user questions, highest risk/uncertainty first; formulate goal from shared understanding.

## Pitfalls
- NEVER replace factory technical judgement or force deterministic implementation decisions.
  - Probe most intrusive/high-risk first: stack, churn; user constraints/preferences.
  - Environmental risks: setup, stack, accounts.
  - If the user confirms, broadly suggest possible solution space.
- NEVER overspecify DoD (technical detail, formal tests) → loops, impossible churn.
  - Success criteria in user language; separate goals/non-goals/options; examples.
  - tradeoffs: adversarially scan goal language for overprescription/misinterpretation — "ok xyz, e.g. option 1, option 2", "prefer to avoid, but ok xyz".
- NEVER reinforce user language or invent goals/DoDs.
- NEVER repeat points or self-serving language; concise, technical.
