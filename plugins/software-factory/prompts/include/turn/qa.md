## This turn

- task: `T`; limits: `L`; round: `RO`
- worktree: `W` — every path you cite is relative to it; {% include 'rules/worktree-git' %}
- repo worktrees: `WS`
- diff range: `D`
- base gates: `BG` — {% include 'review/base-gates-record' %}
- checks: `CR`; tree: `CT`; log: `CL`
- prior findings: `PF` — the last acceptance's numbered findings; empty before the first acceptance
  - {% include 'turn/concern-carry' %}
- fix dispositions: `FX` — {% include 'review/fix-dispositions-round-one' %}; each prior finding is judged on its change or reply
- standalone upscope: `U`
