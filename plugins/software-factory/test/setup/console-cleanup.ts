/**
 * Per-test console capture cleanup, loaded via the `[test] preload` in
 * bunfig.toml. An `afterEach` registered in an imported helper only attaches
 * to the first test file that loads it in a non-isolated Bun run; registering
 * here attaches it to every test file in both isolated and non-isolated runs.
 */
import { afterEach } from "bun:test";
import { releaseConsoleCaptures } from "../helpers/console-capture.js";

afterEach(releaseConsoleCaptures);
