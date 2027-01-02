import { describe, expect, it } from "bun:test";
import {
  findBackpressureCycle,
  findTurnToGateBackpressurePath,
} from "../src/core/semaphore-backpressure.js";

describe("backpressure graph validation", () => {
  it("detects multi-node cycles and turn-to-gate inversion paths", () => {
    expect(
      findBackpressureCycle([
        {
          name: "a",
          max: 1,
          backpressure: [{ target: "b", triggerAt: 1, releaseAt: 0 }],
        },
        {
          name: "b",
          max: 1,
          backpressure: [{ target: "c", triggerAt: 1, releaseAt: 0 }],
        },
        {
          name: "c",
          max: 1,
          backpressure: [{ target: "a", triggerAt: 1, releaseAt: 0 }],
        },
      ]),
    ).toEqual(["a", "b", "c", "a"]);

    const inverted = [
      {
        name: "overall",
        max: 2,
        backpressure: [{ target: "mid", triggerAt: 1, releaseAt: 0 }],
      },
      {
        name: "mid",
        max: 2,
        backpressure: [{ target: "tests-gate", triggerAt: 1, releaseAt: 0 }],
      },
      { name: "tests-gate", max: 1 },
    ];
    expect(
      findTurnToGateBackpressurePath(
        inverted,
        new Set(["overall"]),
        new Set(["tests-gate"]),
      ),
    ).toEqual(["overall", "mid", "tests-gate"]);

    expect(
      findTurnToGateBackpressurePath(
        [
          {
            name: "tests-gate",
            max: 1,
            backpressure: [{ target: "overall", triggerAt: 1, releaseAt: 0 }],
          },
          { name: "overall", max: 3 },
        ],
        new Set(["overall"]),
        new Set(["tests-gate"]),
      ),
    ).toBeUndefined();
  });
});
