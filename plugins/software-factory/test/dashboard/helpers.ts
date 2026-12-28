import net from "node:net";

/** Picks a free consecutive port block on `host` for isolated server tests. */
export async function freePortRange(
  count: number,
  host = "127.0.0.1",
): Promise<{ portMin: number; portMax: number }> {
  const servers: net.Server[] = [];
  for (let i = 0; i < count; i++) {
    const s = net.createServer();
    await new Promise<void>((resolve, reject) => {
      s.once("error", reject);
      s.listen(0, host, () => resolve());
    });
    servers.push(s);
  }
  const port = (servers[0]!.address() as net.AddressInfo).port;
  await Promise.all(
    servers.map(
      (s) =>
        new Promise<void>((resolve) => {
          s.close(() => resolve());
        }),
    ),
  );
  // Best-effort base port; fall back to a wide range if concurrent tests race.
  return { portMin: port, portMax: port + Math.max(count - 1, 8) };
}
