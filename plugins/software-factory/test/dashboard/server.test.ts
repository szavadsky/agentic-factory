import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { dispatch } from "../../src/cli/dispatch.js";
import { startLaunchDashboard } from "../../src/dashboard/launch.js";
import {
  redirectHostForBind,
  renderRedirectHtml,
} from "../../src/dashboard/redirect.js";
import { startDashboardServer } from "../../src/dashboard/server.js";
import {
  DASHBOARD_COOKIE_NAME,
  DASHBOARD_REDIRECT_REL_PATH,
  DASHBOARD_TOKEN_HEADER,
} from "../../src/dashboard/types.js";
import {
  DEFAULT_DASHBOARD_HOST,
  DEFAULT_DASHBOARD_PORT_MAX,
  DEFAULT_DASHBOARD_PORT_MIN,
  dashboardConfigSchema,
} from "../../src/kernel/config/dashboard-schema.js";
import { scaledWaitMs } from "../helpers/host-latency.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";
import { freePortRange } from "./helpers.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()!;
    await cleanup();
  }
});

function makeGoalDir(goal = "demo-goal"): {
  goalDir: string;
  recordsDir: string;
} {
  const root = makeTmp("dashboard-server-");
  const goalDir = path.join(root, "artifacts", goal);
  const recordsDir = path.join(root, "records", goal);
  fs.mkdirSync(goalDir, { recursive: true });
  fs.mkdirSync(recordsDir, { recursive: true });
  return { goalDir, recordsDir };
}

async function startTestServer(
  opts: Partial<Parameters<typeof startDashboardServer>[0]> = {},
) {
  const { goalDir, recordsDir } = makeGoalDir(opts.goal ?? "demo-goal");
  const range = opts.config?.portMin
    ? {}
    : await freePortRange(2, opts.config?.host ?? "127.0.0.1");
  const handle = await startDashboardServer({
    goal: opts.goal ?? "demo-goal",
    goalDir: opts.goalDir ?? goalDir,
    recordsDir: opts.recordsDir ?? recordsDir,
    ...opts,
    config: {
      ...range,
      ...opts.config,
    },
  });
  cleanups.push(() => handle.stop());
  return { handle, goalDir: opts.goalDir ?? goalDir, recordsDir };
}

function cookiePair(setCookie: string | null): string {
  expect(setCookie).toBeTruthy();
  return setCookie!.split(";")[0]!;
}

describe("dashboard access and redirect", () => {
  it("refuses requests without or with a wrong token and advises opening the local page", async () => {
    const { handle, goalDir } = await startTestServer();
    const base = `http://127.0.0.1:${handle.port}`;
    const localPage = path.join(goalDir, DASHBOARD_REDIRECT_REL_PATH);

    const htmlRes = await fetch(`${base}/`, {
      headers: { Accept: "text/html" },
      redirect: "manual",
    });
    expect(htmlRes.status).toBe(403);
    expect(htmlRes.headers.get("set-cookie")).toBeNull();
    expect(htmlRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(htmlRes.headers.get("cache-control")).toBe("no-store");
    const htmlBody = await htmlRes.text();
    expect(htmlBody).toContain(localPage);
    expect(htmlBody).toContain("demo-goal");

    const jsonRes = await fetch(`${base}/api/status`, {
      headers: { Accept: "application/json" },
    });
    expect(jsonRes.status).toBe(403);
    const payload = (await jsonRes.json()) as {
      error: string;
      localPage: string;
      message: string;
    };
    expect(payload.error).toBe("access_denied");
    expect(payload.localPage).toBe(localPage);
    expect(payload.message).toContain(DASHBOARD_REDIRECT_REL_PATH);
    expect(payload.message).toContain('goal "demo-goal"');

    const wrong = "0".repeat(handle.token.length);
    const badRes = await fetch(`${base}/?token=${wrong}`, {
      redirect: "manual",
    });
    expect(badRes.status).toBe(403);
    expect(badRes.headers.get("set-cookie")).toBeNull();
  });

  it("strips the token after the first request, sets an HttpOnly cookie and serves local assets", async () => {
    const { handle, goalDir } = await startTestServer();
    writeTmpFile(
      goalDir,
      "status.json",
      JSON.stringify({
        goal: "demo-goal",
        status: "active",
        iteration: 2,
        summary: { text: "running" },
        tasks: {
          open: [],
          merged: [],
          finished: [],
          parked: [],
          cancelled: [],
        },
      }),
    );
    const base = `http://127.0.0.1:${handle.port}`;

    const first = await fetch(`${base}/?token=${handle.token}&tab=overview`, {
      redirect: "manual",
    });
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).toBe("/?tab=overview");
    expect(first.headers.get("referrer-policy")).toBe("no-referrer");
    expect(first.headers.get("cache-control")).toBe("no-store");
    const setCookie = first.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${DASHBOARD_COOKIE_NAME}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");

    const cookie = cookiePair(setCookie);
    const pageRes = await fetch(`${base}/`, { headers: { Cookie: cookie } });
    expect(pageRes.status).toBe(200);
    const pageHtml = await pageRes.text();
    expect(pageHtml).toContain("Factory Dashboard");
    expect(pageHtml).not.toMatch(/https?:\/\//);

    const assetMatches = [
      ...pageHtml.matchAll(/(?:href|src)=["'](\.[^"']+)["']/g),
    ];
    expect(assetMatches.length).toBeGreaterThanOrEqual(2);
    for (const match of assetMatches) {
      const assetPath = match[1]!.replace(/^\./, "");
      const assetRes = await fetch(`${base}${assetPath}`, {
        headers: { Cookie: cookie },
      });
      expect(assetRes.status).toBe(200);
    }

    const statusRes = await fetch(`${base}/api/status`, {
      headers: { Cookie: cookie },
    });
    expect(statusRes.status).toBe(200);
    expect(((await statusRes.json()) as { goal: string }).goal).toBe(
      "demo-goal",
    );

    const headerRes = await fetch(`${base}/api/health`, {
      headers: { [DASHBOARD_TOKEN_HEADER]: handle.token },
    });
    expect(headerRes.status).toBe(200);

    const traversal = await fetch(`${base}/%2e%2e/package.json`, {
      headers: { Cookie: cookie },
    });
    expect(traversal.status).toBe(404);
  });

  it("reports missing and invalid status.json cleanly without crashing", async () => {
    const { handle, goalDir } = await startTestServer();
    const base = `http://127.0.0.1:${handle.port}`;
    const headers = { [DASHBOARD_TOKEN_HEADER]: handle.token };

    const missing = await fetch(`${base}/api/status`, { headers });
    expect(missing.status).toBe(404);

    writeTmpFile(goalDir, "status.json", "{not-json");
    const broken = await fetch(`${base}/api/status`, { headers });
    expect(broken.status).toBe(502);

    const health = await fetch(`${base}/api/health`, { headers });
    expect(health.status).toBe(200);
  });

  it("checks Origin on write requests and refuses cross-origin or missing-origin writes", async () => {
    let calls = 0;
    const { handle } = await startTestServer({
      onApiRequest(request, url) {
        if (request.method === "POST" && url.pathname === "/api/write") {
          calls += 1;
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return null;
      },
    });
    const base = `http://127.0.0.1:${handle.port}`;
    const auth = { [DASHBOARD_TOKEN_HEADER]: handle.token };

    const noOrigin = await fetch(`${base}/api/write`, {
      method: "POST",
      headers: auth,
    });
    expect(noOrigin.status).toBe(403);

    const evilOrigin = await fetch(`${base}/api/write`, {
      method: "POST",
      headers: { ...auth, Origin: "https://evil.example" },
    });
    expect(evilOrigin.status).toBe(403);

    const nullOrigin = await fetch(`${base}/api/write`, {
      method: "POST",
      headers: { ...auth, Origin: "null" },
    });
    expect(nullOrigin.status).toBe(403);

    const wrongPort = await fetch(`${base}/api/write`, {
      method: "POST",
      headers: { ...auth, Origin: "http://127.0.0.1:1" },
    });
    expect(wrongPort.status).toBe(403);
    expect(calls).toBe(0);

    const sameOrigin = await fetch(`${base}/api/write`, {
      method: "POST",
      headers: { ...auth, Origin: base },
    });
    expect(sameOrigin.status).toBe(200);
    expect(calls).toBe(1);

    const sameReferer = await fetch(`${base}/api/write`, {
      method: "POST",
      headers: { ...auth, Referer: `${base}/settings` },
    });
    expect(sameReferer.status).toBe(200);
    expect(calls).toBe(2);
  });
});

describe("port range, config and redirect page", () => {
  it("defaults to loopback and validates configured host and port range", () => {
    const defaults = dashboardConfigSchema.parse({});
    expect(defaults.enabled).toBe(true);
    expect(defaults.host).toBe(DEFAULT_DASHBOARD_HOST);
    expect(defaults.host).toBe("127.0.0.1");
    expect(defaults.portMin).toBe(DEFAULT_DASHBOARD_PORT_MIN);
    expect(defaults.portMax).toBe(DEFAULT_DASHBOARD_PORT_MAX);

    const wide = dashboardConfigSchema.parse({
      host: "0.0.0.0",
      portMin: 5000,
      portMax: 5010,
    });
    expect(wide.host).toBe("0.0.0.0");

    expect(() =>
      dashboardConfigSchema.parse({ portMin: 5010, portMax: 5000 }),
    ).toThrow();
    expect(() =>
      dashboardConfigSchema.parse({ host: "127.0.0.1 bad" }),
    ).toThrow();
  });

  it("skips busy ports in the range and fails when every port is busy", async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) =>
      blocker.listen(0, "127.0.0.1", resolve),
    );
    const busyPort = (blocker.address() as net.AddressInfo).port;
    cleanups.push(
      () => new Promise<void>((resolve) => blocker.close(() => resolve())),
    );

    const { handle } = await startTestServer({
      config: { host: "127.0.0.1", portMin: busyPort, portMax: busyPort + 20 },
    });
    expect(handle.port).toBeGreaterThan(busyPort);
    expect(handle.port).toBeLessThanOrEqual(busyPort + 20);

    const { goalDir, recordsDir } = makeGoalDir();
    await expect(
      startDashboardServer({
        goal: "blocked",
        goalDir,
        recordsDir,
        config: { host: "127.0.0.1", portMin: busyPort, portMax: busyPort },
      }),
    ).rejects.toThrow(/no available dashboard port/);
  });

  it("rewrites the redirect page with a fresh token on each launch and maps wildcard hosts", async () => {
    const { goalDir, recordsDir } = makeGoalDir("goal&1");
    const range = await freePortRange(2);
    const first = await startDashboardServer({
      goal: "goal&1",
      goalDir,
      recordsDir,
      config: { host: "0.0.0.0", ...range },
    });
    cleanups.push(() => first.stop());
    const firstHtml = fs.readFileSync(first.redirectPath, "utf8");
    expect(firstHtml).toContain(`http://127.0.0.1:${first.port}/?token=`);
    expect(firstHtml).toContain(encodeURIComponent(first.token));
    expect(firstHtml).toContain("goal&amp;1");
    expect(firstHtml).not.toContain("goal&1");
    if (process.platform !== "win32") {
      expect(fs.statSync(first.redirectPath).mode & 0o777).toBe(0o600);
    }

    await first.stop();
    expect(fs.existsSync(first.redirectPath)).toBe(false);
    const second = await startDashboardServer({
      goal: "goal&1",
      goalDir,
      recordsDir,
      config: { host: "0.0.0.0", ...range },
    });
    cleanups.push(() => second.stop());
    const secondHtml = fs.readFileSync(second.redirectPath, "utf8");
    expect(second.token).not.toBe(first.token);
    expect(secondHtml).toContain(second.token);
    expect(secondHtml).not.toContain(first.token);

    const staleRes = await fetch(
      `http://127.0.0.1:${second.port}/?token=${first.token}`,
      { headers: { Accept: "text/html" }, redirect: "manual" },
    );
    expect(staleRes.status).toBe(403);
    expect(await staleRes.text()).toContain(
      second.redirectPath.replaceAll("&", "&amp;"),
    );

    expect(redirectHostForBind("0.0.0.0")).toBe("127.0.0.1");
    expect(redirectHostForBind("::")).toBe("[::1]");
    expect(redirectHostForBind("::1")).toBe("[::1]");
    expect(redirectHostForBind("192.168.1.5")).toBe("192.168.1.5");
    expect(
      renderRedirectHtml({
        goal: "g",
        url: "http://127.0.0.1:4340/?token=abc",
        host: "127.0.0.1",
        port: 4340,
      }),
    ).toContain("window.location.replace(");
  });

  it("serves pre-built public/ assets regardless of process.cwd()", async () => {
    const publicDir = makeTmp("dashboard-public-");
    writeTmpFile(
      publicDir,
      "index.html",
      '<!doctype html><html><body><script src="./bundle.js"></script></body></html>',
    );
    writeTmpFile(publicDir, "bundle.js", "console.log('ok');");

    const originalCwd = process.cwd();
    const otherCwd = makeTmp("dashboard-other-cwd-");
    process.chdir(otherCwd);
    try {
      const { handle } = await startTestServer({ publicDir });
      const res = await fetch(`http://127.0.0.1:${handle.port}/`, {
        headers: { [DASHBOARD_TOKEN_HEADER]: handle.token },
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("./bundle.js");

      const js = await fetch(`http://127.0.0.1:${handle.port}/bundle.js`, {
        headers: { [DASHBOARD_TOKEN_HEADER]: handle.token },
      });
      expect(js.status).toBe(200);
      expect(await js.text()).toContain("console.log('ok');");
    } finally {
      process.chdir(originalCwd);
    }
  });
});

describe("crash isolation and CLI validation", () => {
  it("spawns the standalone server process, isolates failures and cleans up", async () => {
    const { goalDir, recordsDir } = makeGoalDir("spawned");
    const disabled = await startLaunchDashboard({
      goal: "spawned",
      goalDir,
      recordsDir,
      config: { enabled: false },
    });
    expect(disabled).toBeUndefined();

    writeTmpFile(
      goalDir,
      "tasks/alpha.md",
      "---\nslug: alpha\ntitle: Alpha\ntype: development\ndeps: []\n---\n\nBody.\n",
    );
    const range = await freePortRange(2);
    const launched = await startLaunchDashboard({
      goal: "spawned",
      goalDir,
      recordsDir,
      config: { host: "127.0.0.1", ...range },
      taskTypes: {
        development: {
          flow: "implement-review",
          kind: "development",
          schema: "outcome",
          group: "delivery",
          useWhen: "fixture",
        },
      },
      readyTimeoutMs: scaledWaitMs(5_000),
    });
    expect(launched?.ready).toBeDefined();
    cleanups.push(() => launched!.stop());
    const ready = launched!.ready!;
    expect(fs.existsSync(ready.redirectPath)).toBe(true);

    const denied = await fetch(`http://127.0.0.1:${ready.port}/api/health`);
    expect(denied.status).toBe(403);
    const allowed = await fetch(ready.url, { redirect: "manual" });
    expect(allowed.status).toBe(302);
    await launched!.stop();

    const crashScript = path.join(makeTmp("dashboard-crash-"), "crash.ts");
    fs.writeFileSync(crashScript, "process.exit(1);\n", "utf8");
    const missingScript = path.join(
      makeTmp("dashboard-missing-"),
      "missing.ts",
    );
    const launchModule = path.resolve(
      import.meta.dir,
      "../../src/dashboard/launch.ts",
    );
    const parentScript = `
      import { startLaunchDashboard } from ${JSON.stringify(launchModule)};
      const [goalDir, recordsDir, serverScript] = process.argv.slice(1);
      if (!goalDir || !recordsDir || !serverScript) {
        throw new Error("missing subprocess arguments");
      }
      const handle = await startLaunchDashboard({
        goal: "spawned",
        goalDir,
        recordsDir,
        serverScript,
        readyTimeoutMs: 2_000,
      });
      if (handle?.ready) {
        throw new Error("expected crashed dashboard server not to report ready");
      }
      await handle?.stop();
      console.log("PARENT_SURVIVED");
    `;
    for (const serverScript of [crashScript, missingScript]) {
      const result = spawnSync(
        process.execPath,
        ["-e", parentScript, goalDir, recordsDir, serverScript],
        { encoding: "utf8", timeout: scaledWaitMs(10_000) },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("PARENT_SURVIVED");
      expect(result.stderr).not.toContain("error: EPIPE");
    }
  });

  it("refuses invalid `factory dashboard` invocations loudly", async () => {
    const repo = makeTmp("dashboard-cli-");
    writeTmpFile(repo, ".factory/repo.yaml", "baseBranch: main\n");

    expect(await dispatch(["dashboard", "--repo", repo])).toBe(1);
    expect(
      await dispatch(["dashboard", "alpha", "--goal", "beta", "--repo", repo]),
    ).toBe(1);
    expect(await dispatch(["dashboard", "missing-goal", "--repo", repo])).toBe(
      1,
    );
  });
});
