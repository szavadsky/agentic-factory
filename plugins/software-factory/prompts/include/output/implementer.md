## Deliverable

Deliver the result described in `I` for `T` within the design boundaries. Check the existing work against `T`, finish what remains and resolve in-scope issues. Address each finding or reply with evidence when the fix would be wrong, out of scope or a net loss.

{% include 'rules/repo' %}

{% include 'rules/scope' %}

Run setup if needed. Verify the result on the current tree with focused tests and applicable gates. Fix regressions, distinguish baseline failures and report setup or infrastructure problems with evidence.

{% include 'rules/upscope' %}
For an out-of-scope dependency with nothing mergeable, use `do-not-integrate` and explain what is missing.
{% include 'rules/calibration' %}
{% include 'outcome/secondary' -%}
