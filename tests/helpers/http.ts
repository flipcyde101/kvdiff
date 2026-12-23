import http from "node:http";

export interface MockUpstream {
  server: http.Server;
  url: string;
  port: number;
}

/** Loopback HTTP server on a free port. */
export function startMockUpstream(handler: http.RequestListener, host = "127.0.0.1"): Promise<MockUpstream> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject); // a later error must fail the test, not settle this promise again
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("mock upstream has no address"));
        return;
      }
      const shown = addr.address.includes(":") ? `[${addr.address}]` : addr.address;
      resolve({ server, url: `http://${shown}:${addr.port}`, port: addr.port });
    });
  });
}

export function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

/** Read a request body to the end. */
export function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * Poll `check` until it returns a truthy value, or fail after `timeoutMs`. Use it instead of fixed
 * sleeps: it returns as soon as the observable condition holds.
 */
export async function waitFor<T>(check: () => T | Promise<T>, timeoutMs = 3000, what = "condition"): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A one-shot signal a test can await with a bounded timeout. */
export function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

export function withTimeout<T>(p: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms waiting for ${what}`)), timeoutMs);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}
