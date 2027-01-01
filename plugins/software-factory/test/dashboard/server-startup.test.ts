import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { startDashboardServer } from "../../src/dashboard/server.js";
import { makeTmp } from "../helpers/tmp.js";

async function pickFreePort(host = "127.0.0.1"): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, host, () => resolve());
  });
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe("dashboard assets", () => {
  it("builds the page when the launch runs outside the plugin directory", () => {
    const assets = path.resolve(
      import.meta.dir,
      "../../src/dashboard/assets.ts",
    );
    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `const { loadDashboardAssets } = await import(${JSON.stringify(assets)});
const store = await loadDashboardAssets();
const page = await store.serve("/").text();
const linked = [...page.matchAll(/(?:href|src)="\\.\\/([^"]+)"/g)].map((m) => m[1]);
console.log(JSON.stringify(linked.map((name) => store.serve("/" + name)?.status)));`,
      ],
      { cwd: makeTmp("dashboard-cwd-"), stdout: "pipe", stderr: "pipe" },
    );
    expect(child.stderr.toString()).toBe("");
    // One stylesheet and one script, both served.
    expect(JSON.parse(child.stdout.toString())).toEqual([200, 200]);
  });
});

describe("dashboard server startup cleanup", () => {
  it("stops the bound server and frees the port when writing the redirect page fails", async () => {
    const root = makeTmp("dashboard-redirect-fail-");
    const blockedGoalDir = path.join(root, "not-a-directory");
    const recordsDir = path.join(root, "records");
    fs.writeFileSync(blockedGoalDir, "file", "utf8");
    fs.mkdirSync(recordsDir, { recursive: true });
    const port = await pickFreePort();

    await expect(
      startDashboardServer({
        goal: "blocked",
        goalDir: blockedGoalDir,
        recordsDir,
        config: { host: "127.0.0.1", portMin: port, portMax: port },
      }),
    ).rejects.toThrow();

    // Rebinding the exact same port verifies Bun.serve stopped cleanly.
    const rebound = net.createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        rebound.once("error", reject);
        rebound.listen(port, "127.0.0.1", () => resolve());
      });
    } finally {
      if (rebound.listening) {
        await new Promise<void>((resolve) => rebound.close(() => resolve()));
      }
    }
  });

  it("removes its redirect page on stop and keeps a newer server's page", async () => {
    const root = makeTmp("dashboard-redirect-stop-");
    const goalDir = path.join(root, "artifacts", "shared");
    const recordsDir = path.join(root, "records");
    fs.mkdirSync(goalDir, { recursive: true });
    fs.mkdirSync(recordsDir, { recursive: true });
    const port = await pickFreePort();
    const config = { host: "127.0.0.1", portMin: port, portMax: port + 2 };
    const first = await startDashboardServer({
      goal: "shared",
      goalDir,
      recordsDir,
      config,
    });
    const second = await startDashboardServer({
      goal: "shared",
      goalDir,
      recordsDir,
      config,
    });
    try {
      expect(fs.readFileSync(second.redirectPath, "utf8")).toContain(
        second.token,
      );
      await first.stop();
      expect(fs.readFileSync(second.redirectPath, "utf8")).toContain(
        second.token,
      );
      await second.stop();
      expect(fs.existsSync(second.redirectPath)).toBe(false);
    } finally {
      await first.stop();
      await second.stop();
    }
  });
});
