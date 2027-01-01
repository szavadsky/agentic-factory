import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { logger } from "../../src/core/logger.js";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { deliverReport } from "../../src/kernel/reports/deliver.js";
import { reportRel } from "../../src/kernel/reports/files.js";
import { startPeriodicReports } from "../../src/kernel/reports/periodic.js";
import type {
  ReportForDelivery,
  ReportKind,
} from "../../src/kernel/reports/types.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";
import { DEFAULT_RUN_YAML, type E2EGoal, makeGoal } from "./e2e-helpers.js";
import { scriptKernelRoleFallbacks } from "./fake-defaults.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { makeTestEnv, outcome } from "./test-env.js";
import { launchWith, until } from "./tester-helpers.js";

function savedReport(
  root: string,
  kind: ReportKind,
  body: string,
): ReportForDelivery {
  const at = Date.parse("2026-03-04T10:00:00.000Z");
  const rel = reportRel(at, kind);
  writeTmpFile(root, rel, body);
  return {
    kind,
    name: path.posix.basename(rel),
    rel,
    file: path.join(root, rel),
    at: new Date(at).toISOString(),
    body,
  };
}

function writeCommandSink(root: string, outFile: string): string {
  const script = path.join(root, `sink-${path.basename(outFile)}.mjs`);
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  stdin: fs.readFileSync(0, "utf8"),
  kind: process.env.FACTORY_REPORT_KIND,
  name: process.env.FACTORY_REPORT_NAME,
  path: process.env.FACTORY_REPORT_PATH,
  file: process.env.FACTORY_REPORT_FILE,
  at: process.env.FACTORY_REPORT_AT,
}));
`,
    "utf8",
  );
  return script;
}

function writeCommandFail(root: string): string {
  const script = path.join(root, "fail.mjs");
  fs.writeFileSync(
    script,
    "console.error(process.argv[2]); process.exit(2);\n",
    "utf8",
  );
  return script;
}

function runtimeWith(
  reports: KernelRuntime["configs"]["run"]["reports"],
): KernelRuntime {
  const runtime = makeTestEnv(makeTmp("factory-report-delivery-"), {
    fake: new FakeHarness({ id: "fake" }),
    aliases: {},
  });
  runtime.configs.run.reports = reports;
  return runtime;
}

describe("report push delivery", () => {
  it("posts the rendered template to a URL and pipes it to a command with env references resolved from the environment", async () => {
    const root = makeTmp("report-push-");
    const body = "# Report demo\n\nbody with ${PUSH_TOKEN} left as written\n";
    const report = savedReport(root, "mechanical", body);
    const outFile = path.join(root, "command.json");
    const sink = writeCommandSink(root, outFile);
    const requests: Array<{
      url: string;
      method: string;
      authorization: string | null;
      contentType: string | null;
      body: string;
    }> = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        requests.push({
          url: req.url,
          method: req.method,
          authorization: req.headers.get("authorization"),
          contentType: req.headers.get("content-type"),
          body: await req.text(),
        });
        return new Response("ok");
      },
    });
    try {
      const template =
        '{"kind": "{{ kind }}", "tag": "${PUSH_TAG}", "report": {{ report | jsonify }}}';
      await deliverReport(
        {
          command: '"${NODE_BIN}" "${SINK}"',
          url: `http://127.0.0.1:${server.port}/hook?token=\${PUSH_TOKEN}`,
          headers: {
            authorization: "Bearer ${PUSH_TOKEN}",
            "content-type": "application/json",
          },
          template,
        },
        report,
        {
          cwd: root,
          env: {
            NODE_BIN: process.execPath,
            SINK: sink,
            PUSH_TOKEN: "push-secret-9f2c",
            PUSH_TAG: "tag-value",
          },
        },
      );

      expect(requests).toHaveLength(1);
      const request = requests[0]!;
      expect(request.method).toBe("POST");
      expect(new URL(request.url).pathname).toBe("/hook");
      expect(new URL(request.url).searchParams.get("token")).toBe(
        "push-secret-9f2c",
      );
      expect(request.authorization).toBe("Bearer push-secret-9f2c");
      expect(request.contentType).toBe("application/json");
      expect(JSON.parse(request.body)).toEqual({
        kind: "mechanical",
        tag: "tag-value",
        report: body,
      });

      const command = JSON.parse(fs.readFileSync(outFile, "utf8")) as Record<
        string,
        string
      >;
      expect(command.stdin).toBe(request.body);
      expect(command).toMatchObject({
        kind: "mechanical",
        name: report.name,
        path: report.rel,
        file: report.file,
        at: report.at,
      });
      expect(fs.readFileSync(report.file, "utf8")).toBe(body);
    } finally {
      server.stop(true);
    }
  });

  it("redacts env-held credentials from URL, response and command failures", async () => {
    const root = makeTmp("report-push-fail-");
    const report = savedReport(root, "mechanical", "report body\n");
    const secret = "tok/en+secret=42";
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        return new Response(`denied ${req.url}`, { status: 500 });
      },
    });
    try {
      let urlFailure = "";
      try {
        await deliverReport(
          {
            url: `http://127.0.0.1:${server.port}/bot/\${PUSH_TOKEN}/send`,
            headers: { authorization: "Bearer ${PUSH_TOKEN}" },
          },
          report,
          { cwd: root, env: { PUSH_TOKEN: secret } },
        );
      } catch (err) {
        urlFailure = err instanceof Error ? err.message : String(err);
      }
      expect(urlFailure).toContain("HTTP 500");
      expect(urlFailure).toContain("***");
      expect(urlFailure).not.toContain(secret);
      expect(urlFailure).not.toContain(encodeURIComponent(secret));
    } finally {
      server.stop(true);
    }

    const failScript = writeCommandFail(root);
    const commandSecret = "cmd-secret-777";
    let commandFailure = "";
    try {
      await deliverReport(
        { command: '"${NODE_BIN}" "${FAIL}" "${FAIL_SECRET}"' },
        report,
        {
          cwd: root,
          env: {
            NODE_BIN: process.execPath,
            FAIL: failScript,
            FAIL_SECRET: commandSecret,
          },
        },
      );
    } catch (err) {
      commandFailure = err instanceof Error ? err.message : String(err);
    }
    expect(commandFailure).toContain("command exited 2");
    expect(commandFailure).toContain("***");
    expect(commandFailure).not.toContain(commandSecret);

    let missingFailure = "";
    try {
      await deliverReport(
        { url: "http://127.0.0.1:${MISSING_PORT}/hook" },
        report,
        { cwd: root, env: {} },
      );
    } catch (err) {
      missingFailure = err instanceof Error ? err.message : String(err);
    }
    expect(missingFailure).toContain("MISSING_PORT");
    expect(missingFailure).toContain("not set");
    expect(fs.readFileSync(report.file, "utf8")).toBe("report body\n");
  });

  it("keeps a saved report when its push fails and logs the failure without the credential", async () => {
    const secret = "periodic-secret-5150";
    process.env.PUSH_SECRET = secret;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        return new Response(`rejected ${req.url}`, { status: 500 });
      },
    });
    const warn = spyOn(logger, "warn");
    const runtime = runtimeWith({
      everyMinutes: 30,
      push: {
        mechanical: {
          url: `http://127.0.0.1:${server.port}/bot/\${PUSH_SECRET}/send`,
          template: "{{ kind }}: {{ report }}",
        },
      },
    });
    try {
      const { goalDir } = runtime.paths;
      await runtime.store.ensureLayout();
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "stuck-task",
          step: "park",
          round: 1,
          actor: "script",
        },
        { ok: true, cause: { kind: "blocked", detail: "no credentials" } },
      );
      await startPeriodicReports(runtime).close({ reason: "iteration-limit" });

      const reportsDir = path.join(goalDir, "reports");
      const names = fs.readdirSync(reportsDir);
      expect(names).toHaveLength(1);
      const text = fs.readFileSync(path.join(reportsDir, names[0]!), "utf8");
      expect(text).toContain("# Report goal");
      expect(text).toContain("- trigger: launch end");
      expect(text).not.toContain(secret);

      const messages = warn.mock.calls.map((args) => String(args[0]));
      const failure = messages.find((line) =>
        line.includes("report delivery failed (mechanical"),
      );
      expect(failure).toBeDefined();
      expect(failure).toContain("HTTP 500");
      expect(failure).toContain("***");
      expect(failure).not.toContain(secret);
      expect(failure).not.toContain(encodeURIComponent(secret));
    } finally {
      warn.mockRestore();
      server.stop(true);
      delete process.env.PUSH_SECRET;
    }
  });
});

describe("report series delivery", () => {
  it("pushes the report agent's file to the agent target only", async () => {
    const root = makeTmp("report-agent-push-");
    const mechanicalOut = path.join(root, "mechanical.json");
    const agentOut = path.join(root, "agent.json");
    const mechanicalSink = writeCommandSink(root, mechanicalOut);
    const agentSink = writeCommandSink(root, agentOut);
    const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
    const runYamlText = [
      DEFAULT_RUN_YAML.trimEnd(),
      "reports:",
      "  everyMinutes: 60",
      "  agentEveryMinutes: 0.005",
      "  push:",
      "    mechanical:",
      `      command: ${quote(`"${process.execPath}" "${mechanicalSink}"`)}`,
      "    agent:",
      `      command: ${quote(`"${process.execPath}" "${agentSink}"`)}`,
      "",
    ].join("\n");
    const goal: E2EGoal = makeGoal({ runYaml: runYamlText });
    const harness = new FakeHarness({ id: "fake" });
    harness.script(
      async (req, ctx) => {
        await until(() => fs.existsSync(agentOut));
        ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "architect" }) },
    );
    harness.script(
      (req, ctx) => {
        const outFile = /`REPORT` = `([^`]+)`/.exec(promptWithFolder(req))![1]!;
        fs.writeFileSync(outFile, "alpha is moving\n");
        ctx.writeOutcome(outcome({ summary: "reported" }));
        return fakeTurnResult(req);
      },
      {
        when: (req) => fakeTurnIdentity(req).step === "report",
        fallback: true,
      },
    );
    scriptKernelRoleFallbacks(harness);
    try {
      await launchWith(goal, harness);
      const delivered = JSON.parse(fs.readFileSync(agentOut, "utf8")) as Record<
        string,
        string
      >;
      expect(delivered.kind).toBe("agent");
      expect(delivered.stdin).toContain("alpha is moving");
      expect(fs.existsSync(mechanicalOut)).toBe(false);
    } finally {
      removeTreeSync(goal.repo.dir);
    }
  });
});
