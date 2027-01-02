## Tests

You own them: leave `W` with the tests this result deserves.

- **They catch** the plausible regressions of the changed behaviour, at the level where it shows.
- **They last:** near-duplicates merged; no case that fails only because the implementation, a mock or a wording changed.
- **They hold under load:** wait for a condition, not a time; no shared port, no order.

In the product, change what testing and understanding need: a seam, docs, a small omission. Send back only wrong or missing behaviour, with what shows it. A failure the task did not cause: confirm it against the baseline or a retry, report it once, let the work pass.
