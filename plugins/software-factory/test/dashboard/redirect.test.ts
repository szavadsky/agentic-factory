import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  dashboardRedirectUrls,
  renderRedirectHtml,
} from "../../src/dashboard/redirect.js";
import { startDashboardServer } from "../../src/dashboard/server.js";
import type { NetworkInterfaceMap } from "../../src/dashboard/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { freePortRange } from "./helpers.js";

const INTERFACES: NetworkInterfaceMap = {
  lo: [
    { address: "127.0.0.1", family: "IPv4", internal: true },
    { address: "::1", family: "IPv6", internal: true },
  ],
  eth0: [
    { address: "192.168.1.5", family: "IPv4", internal: false },
    { address: "10.0.0.7", family: "IPv4", internal: false },
    { address: "169.254.10.20", family: "IPv4", internal: false },
    { address: "fe80::1", family: "IPv6", internal: false },
    { address: "2001:db8::5", family: "IPv6", internal: false },
  ],
  wlan0: [
    { address: "192.168.1.5", family: "IPv4", internal: false },
    { address: "2001:db8::9", family: "IPv6", internal: false },
  ],
};

describe("dashboard redirect page machine addresses", () => {
  it("lists loopback first, then deduplicated non-link-local machine addresses", () => {
    expect(
      dashboardRedirectUrls("0.0.0.0", 4340, "tok en", INTERFACES),
    ).toEqual([
      "http://127.0.0.1:4340/?token=tok%20en",
      "http://10.0.0.7:4340/?token=tok%20en",
      "http://192.168.1.5:4340/?token=tok%20en",
    ]);
  });

  it("lists IPv4 and IPv6 machine addresses for a dual-stack wildcard and none for explicit binds", () => {
    expect(dashboardRedirectUrls("::", 4340, "t", INTERFACES)).toEqual([
      "http://[::1]:4340/?token=t",
      "http://10.0.0.7:4340/?token=t",
      "http://192.168.1.5:4340/?token=t",
      "http://[2001:db8::5]:4340/?token=t",
      "http://[2001:db8::9]:4340/?token=t",
    ]);
    expect(dashboardRedirectUrls("192.168.1.5", 4340, "t", INTERFACES)).toEqual(
      ["http://192.168.1.5:4340/?token=t"],
    );
    expect(dashboardRedirectUrls("127.0.0.1", 4340, "t", INTERFACES)).toEqual([
      "http://127.0.0.1:4340/?token=t",
    ]);
  });

  it("renders only loopback and auto-redirects to it when no machine address exists", () => {
    const urls = dashboardRedirectUrls("0.0.0.0", 4340, "t", {
      lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      eth0: [{ address: "169.254.1.2", family: "IPv4", internal: false }],
    });
    expect(urls).toEqual(["http://127.0.0.1:4340/?token=t"]);
    const html = renderRedirectHtml({
      goal: "g",
      url: urls[0]!,
      host: "0.0.0.0",
      port: 4340,
      alternateUrls: [],
    });
    expect(html).toContain("http://127.0.0.1:4340/?token=t");
    expect(html).toContain('<a href="http://127.0.0.1:4340/?token=t"');
    expect(html).toContain(">Open dashboard<");
    expect(html.match(/<a href=/g)).toHaveLength(1);
    expect(html).toContain('content="0;url=http://127.0.0.1:4340/?token=t"');
    expect(html).toContain(
      'window.location.replace("http://127.0.0.1:4340/?token=t")',
    );
  });

  it("renders clickable loopback and machine links without auto-redirecting", () => {
    const html = renderRedirectHtml({
      goal: "g<1>",
      url: "http://127.0.0.1:4340/?token=abc",
      host: "0.0.0.0",
      port: 4340,
      alternateUrls: [
        "http://192.168.1.5:4340/?token=abc",
        "http://[2001:db8::5]:4340/?token=abc",
      ],
    });
    const loopback = html.indexOf("http://127.0.0.1:4340/?token=abc");
    const machine = html.indexOf("http://192.168.1.5:4340/?token=abc");
    const machine6 = html.indexOf("http://[2001:db8::5]:4340/?token=abc");
    expect(loopback).toBeGreaterThanOrEqual(0);
    expect(machine).toBeGreaterThan(loopback);
    expect(machine6).toBeGreaterThan(machine);
    expect(html).toContain('<a href="http://127.0.0.1:4340/?token=abc"');
    expect(html).toContain('<a href="http://192.168.1.5:4340/?token=abc"');
    expect(html).toContain('<a href="http://[2001:db8::5]:4340/?token=abc"');
    expect(html).toContain(">http://127.0.0.1:4340/<");
    expect(html).toContain(">http://192.168.1.5:4340/<");
    expect(html).toContain(">http://[2001:db8::5]:4340/<");
    expect(html.match(/<a href=/g)).toHaveLength(3);
    expect(html).not.toContain('content="0;url=');
    expect(html).not.toContain("window.location.replace");
    expect(html).not.toContain('http-equiv="refresh"');
    expect(html).toContain("g&lt;1&gt;");
    expect(html).not.toContain("g<1>");
  });

  it("writes the machine address into the goal link file for a wildcard bind", async () => {
    const root = makeTmp("dashboard-wildcard-");
    const goalDir = path.join(root, "artifacts", "demo");
    const recordsDir = path.join(root, "records", "demo");
    fs.mkdirSync(goalDir, { recursive: true });
    fs.mkdirSync(recordsDir, { recursive: true });
    const range = await freePortRange(2);
    const handle = await startDashboardServer({
      goal: "demo",
      goalDir,
      recordsDir,
      config: { host: "0.0.0.0", ...range },
      networkInterfaces: INTERFACES,
    });
    try {
      const html = fs.readFileSync(handle.redirectPath, "utf8");
      const loopback = `http://127.0.0.1:${handle.port}/?token=${encodeURIComponent(handle.token)}`;
      const machine = `http://192.168.1.5:${handle.port}/?token=${encodeURIComponent(handle.token)}`;
      expect(handle.url).toBe(loopback);
      expect(html).toContain(loopback);
      expect(html).toContain(machine);
      expect(html.indexOf(loopback)).toBeLessThan(html.indexOf(machine));
      expect(html).not.toContain("169.254");
      expect(html).not.toContain("2001:db8");
    } finally {
      await handle.stop();
    }
  });
});
