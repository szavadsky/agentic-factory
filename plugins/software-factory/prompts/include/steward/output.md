## Code standard

{% include 'rules/clean-code' %}
{% include 'rules/build-approach' %}

## Calibration

{% include 'rules/calibration' %}

## Output

### Primary — merge result on `BRANCH` in `W`

- The integration head `HEAD` merged with every conflict in `CONFLICTS` resolved, gates green or the red named.

Gates and what the base last showed: `GATES`, `BASE_GATES`. With repository worktrees listed in `REPOS`, they are the only writable trees.

### Secondary — outcome

{% include 'outcome/report' %}

## This turn
