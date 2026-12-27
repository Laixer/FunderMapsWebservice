import { expect, test } from "bun:test";

// The real server in a child process, with a database that accepts connections and never answers: the readiness check
// (2 s timeout) is then a request that is still under way when the process is told to stop.
test("a stop takes no new requests and lets the ones under way finish", async () => {
  const database = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const free = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = String(free.port);
  const url = `http://127.0.0.1:${port}`;
  await free.stop(true);
  const server = Bun.spawn([process.execPath, new URL("./index.ts", import.meta.url).pathname], {
    env: { ...process.env, PORT: port, DATABASE_URL: `postgres://ws@127.0.0.1:${database.port}/x?sslmode=disable` },
    stdout: "ignore",
    stderr: "ignore",
  });
  const up = () => fetch(`${url}/health`, { keepalive: false }).then((r) => r.ok, () => false);
  try {
    while (!(await up())) await Bun.sleep(20);
    const underWay = fetch(`${url}/v4/health`).then((r) => r.status);
    await Bun.sleep(200);
    server.kill("SIGTERM");
    await Bun.sleep(300);
    expect(await up()).toBe(false);
    expect(await underWay).toBe(503);
    expect(await server.exited).toBe(0);
  } finally {
    server.kill("SIGKILL");
    database.stop(true);
  }
}, 15_000);
