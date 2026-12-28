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
});
