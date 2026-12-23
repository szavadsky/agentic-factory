import { describe, it } from "bun:test";
import {
  advancesReusedBaseWorktreeToIntegrationHeadPart1,
  advancesReusedBaseWorktreeToIntegrationHeadPart2,
  parksEmptyDiffWhenRedChecksFixTurnPart1,
  parksEmptyDiffWhenRedChecksFixTurnPart2,
  parksEmptyDiffWhenRedChecksFixTurnPart3,
  resolvesReusedWorktreeFirstTurnPart1,
  resolvesReusedWorktreeFirstTurnPart2,
  resumesFirstTurnResolveAfterCrashPart1,
  resumesFirstTurnResolveAfterCrashPart2,
} from "./base-sync-resolve-scenarios.js";
import { lastCallReviewFlows } from "./last-call-flows.js";
import { cleanupFlowRepo, setupFlowRepo } from "./s2-helpers.js";

describe("parked continuation syncs to the integration head", () => {
  registerParkedContinuationSyncsToTheIntegrationHeadPart1();
  registerParkedContinuationSyncsToTheIntegrationHeadPart2();
  registerParkedContinuationSyncsToTheIntegrationHeadPart3();
  registerParkedContinuationSyncsToTheIntegrationHeadPart4();
});

function registerParkedContinuationSyncsToTheIntegrationHeadPart1(): void {
  it("resolves a reused-worktree first-turn conflict in the turn", async () => {
    // Last-call review: alpha's reject parks on its first call.
    const { repo, goal } = setupFlowRepo({
      process: { flows: lastCallReviewFlows() },
    });
    try {
      const scope1 = await resolvesReusedWorktreeFirstTurnPart1(repo, goal);
      await resolvesReusedWorktreeFirstTurnPart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 180_000);
}

function registerParkedContinuationSyncsToTheIntegrationHeadPart2(): void {
  it("resumes a first-turn resolve after a crash without committing markers", async () => {
    // Last-call review: alpha's reject parks on its first call.
    const { repo, goal } = setupFlowRepo({
      process: { flows: lastCallReviewFlows() },
    });
    try {
      const scope1 = await resumesFirstTurnResolveAfterCrashPart1(repo, goal);
      await resumesFirstTurnResolveAfterCrashPart2(repo, goal, scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 180_000);
}

function registerParkedContinuationSyncsToTheIntegrationHeadPart3(): void {
  it("advances a reused base worktree to the integration head before the fix turn", async () => {
    // Last-call review: alpha's reject parks on its first call.
    const { repo, goal } = setupFlowRepo({
      process: { flows: lastCallReviewFlows() },
    });
    try {
      const scope1 = await advancesReusedBaseWorktreeToIntegrationHeadPart1(
        repo,
        goal,
      );
      await advancesReusedBaseWorktreeToIntegrationHeadPart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 180_000);
}

function registerParkedContinuationSyncsToTheIntegrationHeadPart4(): void {
  it.skipIf(process.platform === "win32")(
    "parks empty-diff when a red-checks fix turn after a base-advance writes nothing, never merges",
    async () => {
      // No review awaits an answer here: the fix turn loops on red task checks,
      // so an empty fix still parks instead of deferring to a reviewer.
      // Last-call review: alpha's reject parks on its first call.
      const { repo, goal } = setupFlowRepo({
        gates: [{ id: "no-beta", command: "test ! -f beta.txt" }],
        process: { flows: lastCallReviewFlows() },
      });
      try {
        const scope1 = await parksEmptyDiffWhenRedChecksFixTurnPart1(
          repo,
          goal,
        );
        const scope2 = await parksEmptyDiffWhenRedChecksFixTurnPart2(
          repo,
          scope1,
        );
        await parksEmptyDiffWhenRedChecksFixTurnPart3(scope2);
      } finally {
        cleanupFlowRepo(repo);
      }
    },
    180_000,
  );
}
