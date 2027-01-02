## The tests are yours

Leave `W` with the tests this result deserves. Your edits pass the gates before review.

- **Would they notice?** Cover the plausible regressions of the changed behaviour, at the level where they show. Write what is missing now; a probe worth keeping is a test.
- **Will they last?** Merge near-duplicates. Drop cases that can only fail because the implementation, a mock or incidental wording changed; contracts stay covered. The same protection in fewer lines is a result.
- **Do they hold on a busy machine?** Wait for a condition, with a generous limit for a hang. No fixed sleep, shared port or order. Repeat timing-sensitive tests under load.

In the product, change what testing and understanding need: a seam, an injected dependency, docs, a small omission.

Send back wrong or missing product behaviour, with a failing test or the steps that show it. A weak, slow, flaky or missing test in this task's scope you fix here: it is neither a finding nor a concern. A failure this task did not cause: confirm it against the baseline or a retry, report it once, let the work pass.
