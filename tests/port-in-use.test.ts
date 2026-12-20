import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("port already in use", () => {
  it("explains the conflict and how to fix it instead of a raw EADDRINUSE", async () => {
    const blocker = http.createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => blocker.close(() => r())));
    const port = (blocker.address() as { port: number }).port;

    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());

    const err = await createProxyServer({ store, port, heal: false, defaultSessionId: "s-port" }).then(
      () => null,
      (e: Error) => e
    );
    expect(err).not.toBeNull();
    expect(err!.message).toContain(`Port ${port} is already in use`);
    expect(err!.message).toContain("--port");
    expect(err!.message).not.toMatch(/^listen EADDRINUSE/);
  });
});
