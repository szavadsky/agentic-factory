import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FIXTURE_PROCESS_DEFAULT } from "../helpers/fixture-process.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { loadConfigs } from "../../src/kernel/config.js";
import type { TurnTarget } from "../../src/kernel/flow-context.js";
import { resumeNote } from "../../src/kernel/flow-context-sessions.js";
import type { Steer } from "../../src/kernel/mailbox.js";
import { mergeConflictAsk } from "../../src/kernel/merge-conflict.js";
import {
  planCheckLadderNote,
  pmLadderNote,
  stallLadderNote,
  steerInjectionNote,
  steerLadderNote,
} from "../../src/kernel/pm/prompts.js";
import { dryRunPrompts } from "../../src/kernel/prompt-dry-run.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import { sagaReminderVar } from "../../src/kernel/saga-reminder.js";

const TEST_TIMEOUT_MS = 300_000;
if (process.platform === "win32") setDefaultTimeout(TEST_TIMEOUT_MS);

const OVERRIDDEN_FRAGMENTS = [
  "bootstrap-assignment",
  "digest-steer",
  "gate-last-call",
  "merge-conflict",
  "pm-ladder",
  "pm-steer-inject",
  "resume",
  "saga-reminder",
  "standalone-upscope",
] as const;

let root: string;

beforeEach(() => {
  root = makeTmp("factory-fragment-overrides-");
});

afterEach(() => {
  removeTree(root);
});

function writeOverride(name: string, body: string): void {
  const dir = path.join(root, ".factory/prompts/top/messages");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.md`), body, "utf8");
}

describe("prompt fragment overrides", () => {
  it(
    "honours repo overrides for every kernel and CLI prompt fragment",
    () => {
      for (const name of OVERRIDDEN_FRAGMENTS) {
        writeOverride(name, `custom-${name}-marker\n`);
      }

      const configs = loadConfigs(root, {
        processDefaultPath: FIXTURE_PROCESS_DEFAULT,
      });
      const renders = new Map(
        dryRunPrompts(configs, root).map((render) => [
          render.name,
          render.text,
        ]),
      );
      for (const name of OVERRIDDEN_FRAGMENTS) {
        expect(renders.get(name)?.trim()).toBe(`custom-${name}-marker`);
      }
      const prompts = loadPrompts(configs.process, root);
      const target: TurnTarget = {
        prompt: "pm",
        alias: "pm-strong",
        harness: new FakeHarness({ id: "fake" }),
        model: { id: "m1" },
        tiers: [],
        tierOffset: 0,
      };
      expect(
        pmLadderNote(
          prompts,
          { alias: "pm-strong", mandate: "escalated-first" },
          target,
          [],
        ),
      ).toBe("custom-pm-ladder-marker");
      const steer: Steer = {
        id: "s1",
        file: "001-s1.md",
        relPath: "mailbox/inbox/001-s1.md",
        text: "recheck api",
        hash: "abc123",
        urgent: false,
      };
      expect(steerInjectionNote(prompts, steer)).toBe(
        "custom-pm-steer-inject-marker",
      );
      expect(mergeConflictAsk(prompts, "abcdef123456", ["a.ts"])).toBe(
        "custom-merge-conflict-marker",
      );
      expect(sagaReminderVar(prompts, 25, 20)).toBe(
        "custom-saga-reminder-marker\n\n",
      );
      expect(resumeNote(prompts, "relaunch", { branch: "feat/x" })).toBe(
        "\ncustom-resume-marker",
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "honours repo overrides for both turn-map layers",
    () => {
      writeOverride(
        "turn-map-instruction",
        "custom-turn-map-instruction-marker `{{context_map_path}}`\n",
      );
      writeOverride(
        "turn-map",
        "custom-turn-map-marker\n{{context_map_sections}}\n",
      );

      const renders = new Map(
        dryRunPrompts(
          loadConfigs(root, { processDefaultPath: FIXTURE_PROCESS_DEFAULT }),
          root,
        ).map((render) => [render.name, render.text]),
      );
      expect(renders.get("turn-map-instruction")).toContain(
        "custom-turn-map-instruction-marker",
      );
      expect(renders.get("turn-map")).toContain("custom-turn-map-marker");
      expect(renders.get("implementer")).toContain(
        "custom-turn-map-instruction-marker",
      );
      expect(renders.get("implementer")).toContain("custom-turn-map-marker");
      expect(renders.get("implementer")).toContain("## instruction");
    },
    TEST_TIMEOUT_MS,
  );
});

function sampleTarget(): TurnTarget {
  return {
    prompt: "pm",
    alias: "pm-strong",
    harness: new FakeHarness({ id: "fake" }),
    model: { id: "m1" },
    tiers: [],
    tierOffset: 0,
  };
}

const LADDER_FIXTURE = `{%- if escalated != "" -%}escalated {{ alias }}/{{ model }};{% endif -%}
{%- if retry != "" -%}retry;{% endif -%}
mode={{ mode }}
{%- if findings != "" %}
Findings:
{{ findings -}}
{% endif %}
`;

describe("pm-ladder modes", () => {
  it("renders each ladder mode with its escalation, retry and findings variables", () => {
    writeOverride("pm-ladder", LADDER_FIXTURE);
    const prompts = loadPrompts(
      loadConfigs(root, { processDefaultPath: FIXTURE_PROCESS_DEFAULT })
        .process,
      root,
    );
    const target = sampleTarget();

    expect(
      pmLadderNote(
        prompts,
        { alias: "pm-strong", mandate: "escalated-retry" },
        target,
        ["missing task"],
      ),
    ).toBe("escalated pm-strong/m1;retry;mode=plan\nFindings:\n- missing task");
    expect(
      steerLadderNote(
        prompts,
        { alias: "pm-strong", mandate: "escalated-first" },
        target,
        [],
      ),
    ).toBe("escalated pm-strong/m1;mode=steer");
    expect(
      stallLadderNote(
        prompts,
        { alias: "pm-strong", mandate: "retry" },
        target,
        ["parked a", "parked b"],
      ),
    ).toBe("retry;mode=stall\nFindings:\n- parked a\n- parked b");
    expect(
      planCheckLadderNote(
        prompts,
        { alias: "pm-strong", mandate: "first" },
        target,
        [],
      ),
    ).toBe("mode=plan-check");
  });
});

describe("resume note remedy", () => {
  it("tells a relaunch after an output-limit crash to redirect command output", () => {
    const configs = loadConfigs(root, {
      processDefaultPath: FIXTURE_PROCESS_DEFAULT,
    });
    const prompts = loadPrompts(configs.process, root);
    const plain = resumeNote(prompts, "relaunch", { branch: "feat/x" });
    const remedied = resumeNote(prompts, "relaunch", {
      branch: "feat/x",
      remedy: "redirect-output",
    });
    expect(plain).not.toContain("redirected to a file");
    expect(remedied).toContain("output redirected to a file");
    expect(remedied).toContain("never `wait` on a job whose output streams");
  });
});
