import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import { main } from "../src/cli.js";
import { removeAccessTokenFile, tokensMatch, writeAccessTokenFile } from "../src/proxy/auth.js";

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Raw request with full control over Host/Origin/Cookie headers. Streams (SSE) are cut after the head. */
function send(port: number, path: string, headers: Record<string, string> = {}, method = "GET"): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const isStream = String(res.headers["content-type"] ?? "").includes("text/event-stream");
      let body = "";
      res.on("data", (c: Buffer) => {
        body += c.toString("utf8");
        if (isStream) {
          req.destroy();
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        }
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ECONNRESET") return;
      reject(err);
    });
    req.end();
  });
}

const API_PATHS = ["/__kvdiff/api/sessions", "/__kvdiff/api/sessions/s-auth/turns", "/__kvdiff/api/events"];

describe("H1: session API requires the per-launch access token", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function startProxy(host = "127.0.0.1") {
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    store.createSession({ id: "s-auth", label: "claude", healed: false });
    const proxy = await createProxyServer({ store, port: 0, host, heal: false, defaultSessionId: "s-auth" });
    cleanups.push(() => proxy.close());
    return proxy;
  }

  it("generates a 32-byte base64url token per launch and exposes the startup link", async () => {
    const a = await startProxy();
    const b = await startProxy();
    expect(a.accessToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b.accessToken).not.toBe(a.accessToken);
    expect(a.uiUrl).toBe(`${a.url}/?token=${a.accessToken}`);
  });

  it.each(API_PATHS)("%s: missing or invalid credentials get a 401 JSON error that points at the startup link", async (path) => {
    const proxy = await startProxy();
    const host = { Host: `127.0.0.1:${proxy.port}` };
    const wrong = "x".repeat(43);
    const attempts: Array<Record<string, string>> = [
      host,
      { ...host, Authorization: `Bearer ${wrong}` },
      { ...host, Authorization: "Bearer " },
      { ...host, Authorization: `Basic ${proxy.accessToken}` },
      { ...host, Cookie: `kvdiff_token_${proxy.port}=${wrong}` },
      // the right token under another instance's cookie name does not count
      { ...host, Cookie: `kvdiff_token_${proxy.port + 1}=${proxy.accessToken}` },
    ];
    for (const headers of attempts) {
      const res = await send(proxy.port, path, headers);
      expect(res.status, JSON.stringify(headers)).toBe(401);
      expect(res.headers["content-type"]).toContain("application/json");
      expect(res.headers["www-authenticate"]).toMatch(/^Bearer/);
      const body = JSON.parse(res.body) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("unauthorized");
      expect(body.error.message).toMatch(/printed when it started/);
      expect(res.body).not.toContain(proxy.accessToken);
      expect(res.body).not.toContain("s-auth");
    }
  });

  it.each(API_PATHS)("%s: the valid token works as a Bearer header and as the port-scoped cookie", async (path) => {
    const proxy = await startProxy();
    const host = { Host: `127.0.0.1:${proxy.port}` };
    const bearer = await send(proxy.port, path, { ...host, Authorization: `Bearer ${proxy.accessToken}` });
    expect(bearer.status).toBe(200);
    const cookie = await send(proxy.port, path, {
      ...host,
      Cookie: `other=1; kvdiff_token_${proxy.port}=${proxy.accessToken}`,
    });
    expect(cookie.status).toBe(200);
    if (path.endsWith("/events")) {
      expect(cookie.body).toContain('"type":"connected"');
    } else {
      expect(() => JSON.parse(cookie.body)).not.toThrow();
    }
  });

  it("the printed link sets an HttpOnly SameSite=Strict cookie and 302-redirects to / without the token", async () => {
    const proxy = await startProxy();
    const host = { Host: `127.0.0.1:${proxy.port}` };
    const res = await send(proxy.port, `/?token=${proxy.accessToken}`, host);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/");
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    const setCookie = (res.headers["set-cookie"] ?? []).join("\n");
    expect(setCookie).toContain(`kvdiff_token_${proxy.port}=${proxy.accessToken}`);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    expect(setCookie).toMatch(/Path=\//);

    const cookie = setCookie.split(";")[0];
    const sessions = await send(proxy.port, "/__kvdiff/api/sessions", { ...host, Cookie: cookie });
    expect(sessions.status).toBe(200);
    expect((JSON.parse(sessions.body) as Array<{ id: string }>)[0].id).toBe("s-auth");
  });

  /** RFC 6265 section 5.1.4: whether a browser attaches a cookie with `cookiePath` to `requestPath`. */
  function pathMatches(cookiePath: string, requestPath: string): boolean {
    if (requestPath === cookiePath) return true;
    if (!requestPath.startsWith(cookiePath)) return false;
    return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
  }

  it("N02: the cookie is scoped to the session API path, so a browser sends it nowhere else on this host", async () => {
    const proxy = await startProxy();
    const host = { Host: `127.0.0.1:${proxy.port}` };
    const res = await send(proxy.port, `/?token=${proxy.accessToken}`, host);
    const setCookie = res.headers["set-cookie"] ?? [];
    expect(setCookie).toHaveLength(1);
    const [pair, ...attributes] = setCookie[0].split(";").map((part) => part.trim());
    expect(pair).toBe(`kvdiff_token_${proxy.port}=${proxy.accessToken}`);
    // Cookies ignore the port: with Path=/ every other server on this host name (a dev server on
    // 127.0.0.1:3000, and whatever it proxies to) would be sent the token with every request.
    expect(attributes.sort()).toEqual(["HttpOnly", "Path=/__kvdiff/api", "SameSite=Strict"]);
    const cookiePath = attributes.find((a) => a.startsWith("Path="))!.slice("Path=".length);

    for (const elsewhere of ["/", "/index.html", "/assets/index.js", "/v1/messages", "/api/sessions", "/__kvdiff", "/__kvdiff/", "/__kvdiff/apix", "/__kvdiff/api-v2/sessions"]) {
      expect(pathMatches(cookiePath, elsewhere), elsewhere).toBe(false);
    }
    // The page still works after the redirect and after a reload: every request the UI makes with
    // credentials is under the cookie's path, and the server accepts the cookie there.
    for (const path of API_PATHS) {
      expect(pathMatches(cookiePath, path), path).toBe(true);
      expect((await send(proxy.port, path, { ...host, Cookie: pair })).status, path).toBe(200);
    }
    const page = await send(proxy.port, "/", host);
    expect(page.status).toBe(200);
    const uiClient = readFileSync(join(import.meta.dirname, "..", "ui", "src", "api.ts"), "utf8");
    const requested = [...uiClient.matchAll(/["'`](\/[A-Za-z_][^"'`\s]*)/g)].map((m) => m[1]);
    expect(requested.length).toBeGreaterThanOrEqual(3);
    for (const url of requested) expect(pathMatches(cookiePath, url.replace(/\$\{.*$/, "x")), url).toBe(true);
  });

  it("N02: a cookie of the same name from another server on this host name does not lock the page out", async () => {
    const proxy = await startProxy();
    const host = { Host: `127.0.0.1:${proxy.port}` };
    const name = `kvdiff_token_${proxy.port}`;
    // Cookies ignore the port, so any server on this host name can set a cookie called
    // kvdiff_token_<port>, and one with a longer path is sent before kvdiff's own. The token is
    // accepted wherever it stands among them; without it the request is still refused.
    const path = "/__kvdiff/api/sessions";
    const status = async (cookie: string) => (await send(proxy.port, path, { ...host, Cookie: cookie })).status;
    expect(await status(`${name}=not-the-token; ${name}=${proxy.accessToken}`)).toBe(200);
    expect(await status(`${name}=${proxy.accessToken}; ${name}=not-the-token`)).toBe(200);
    expect(await status(`other=1; ${name}=; ${name}=x; theme=dark; ${name}=${proxy.accessToken}`)).toBe(200);
    expect(await status(`${name}=not-the-token; ${name}=also-wrong`)).toBe(401);
    expect(await status(`${name}=not-the-token; kvdiff_token_1=${proxy.accessToken}`)).toBe(401);
    expect(await status(`${name}x=${proxy.accessToken}; x${name}=${proxy.accessToken}`)).toBe(401);
  });

  it("a wrong token on the link redirects without setting a cookie", async () => {
    const proxy = await startProxy();
    const res = await send(proxy.port, "/?token=nope", { Host: `127.0.0.1:${proxy.port}` });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/");
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("static UI assets stay public; proxy traffic to providers is not gated by the token", async () => {
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => upstream.close(() => r())));
    const upAddr = upstream.address();
    if (!upAddr || typeof upAddr === "string") throw new Error("no addr");

    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      defaultSessionId: "s-pass",
      upstreamOpenAi: `http://127.0.0.1:${upAddr.port}`,
    });
    cleanups.push(() => proxy.close());

    const index = await send(proxy.port, "/", { Host: `127.0.0.1:${proxy.port}` });
    expect(index.status).toBe(200);
    const asset = await send(proxy.port, "/assets/brand/mark.svg", { Host: `127.0.0.1:${proxy.port}` });
    expect(asset.status).toBe(200);

    const passthrough = await fetch(`${proxy.url}/v1/embeddings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"input":"x","model":"text-embedding-3-small"}',
    });
    expect(passthrough.status).toBe(200);
    expect(await passthrough.text()).toBe('{"ok":true}');
  });

  it("Host and Origin must match the exact listener address, even with a valid token", async () => {
    const proxy = await startProxy();
    const auth = { Authorization: `Bearer ${proxy.accessToken}` };
    const ok = (h: string) => send(proxy.port, "/__kvdiff/api/sessions", { ...auth, Host: h });
    expect((await ok(`127.0.0.1:${proxy.port}`)).status).toBe(200);
    expect((await ok(`localhost:${proxy.port}`)).status).toBe(200);
    expect((await ok(`[::1]:${proxy.port}`)).status).toBe(200);
    expect((await ok(`127.0.0.2:${proxy.port}`)).status).toBe(403);
    expect((await ok(`127.0.0.1:${proxy.port + 1}`)).status).toBe(403);
    expect((await ok(`127.0.0.1`)).status).toBe(403);
    expect((await ok(`evil.example:${proxy.port}`)).status).toBe(403);
    const badOrigin = await send(proxy.port, "/__kvdiff/api/sessions", {
      ...auth,
      Host: `127.0.0.1:${proxy.port}`,
      Origin: `http://127.0.0.1:${proxy.port + 1}`,
    });
    expect(badOrigin.status).toBe(403);
    // Origin must be exactly the origin the request was addressed to, not merely another allowed name.
    const crossName = await send(proxy.port, "/__kvdiff/api/sessions", {
      ...auth,
      Host: `127.0.0.1:${proxy.port}`,
      Origin: `http://localhost:${proxy.port}`,
    });
    expect(crossName.status).toBe(403);
    const goodOrigin = await send(proxy.port, "/__kvdiff/api/sessions", {
      ...auth,
      Host: `127.0.0.1:${proxy.port}`,
      Origin: `http://127.0.0.1:${proxy.port}`,
    });
    expect(goodOrigin.status).toBe(200);
    const goodLocalhost = await send(proxy.port, "/__kvdiff/api/sessions", {
      ...auth,
      Host: `localhost:${proxy.port}`,
      Origin: `http://localhost:${proxy.port}`,
    });
    expect(goodLocalhost.status).toBe(200);
    const opaque = await send(proxy.port, "/__kvdiff/api/sessions", { ...auth, Host: `127.0.0.1:${proxy.port}`, Origin: "null" });
    expect(opaque.status).toBe(403);
  });

  it("R21: Host and Origin carry an address only, no user info, path, query or fragment", async () => {
    const proxy = await startProxy();
    const auth = { Authorization: `Bearer ${proxy.accessToken}` };
    const p = proxy.port;
    for (const host of [`attacker@127.0.0.1:${p}`, `127.0.0.1:${p}/evil`, `127.0.0.1:${p}?x=1`, `127.0.0.1:${p}#f`, `u:pw@localhost:${p}`]) {
      expect((await send(p, "/__kvdiff/api/sessions", { ...auth, Host: host })).status, host).toBe(403);
    }
    for (const origin of [`http://attacker@127.0.0.1:${p}`, `http://127.0.0.1:${p}/evil`, `http://127.0.0.1:${p}?x=1`, `http://127.0.0.1:${p}#f`]) {
      expect((await send(p, "/__kvdiff/api/sessions", { ...auth, Host: `127.0.0.1:${p}`, Origin: origin })).status, origin).toBe(403);
    }
    expect((await send(p, "/__kvdiff/api/sessions", { ...auth, Host: `127.0.0.1:${p}`, Origin: `http://127.0.0.1:${p}` })).status).toBe(200);
  });

  it.each(["/v1/messages", "/v1/embeddings"])(
    "%s: UI credentials never reach the provider, while provider credentials and other cookies survive",
    async (path) => {
      const seen: http.IncomingHttpHeaders[] = [];
      const upstream = http.createServer((req, res) => {
        seen.push(req.headers);
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"id":"m","type":"message","usage":{"input_tokens":1,"output_tokens":1}}');
        });
      });
      await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
      cleanups.push(() => new Promise<void>((r) => upstream.close(() => r())));
      const upAddr = upstream.address();
      if (!upAddr || typeof upAddr === "string") throw new Error("no addr");
      const store = new KvStore(":memory:");
      cleanups.push(() => store.close());
      const proxy = await createProxyServer({
        store,
        port: 0,
        heal: false,
        defaultSessionId: "s-iso",
        upstreamAnthropic: `http://127.0.0.1:${upAddr.port}`,
      });
      cleanups.push(() => proxy.close());
      const body = '{"model":"claude-sonnet-4-5","max_tokens":1,"messages":[{"role":"user","content":"hi"}]}';
      const base = { "content-type": "application/json", "anthropic-version": "2023-06-01" };
      // 1. provider credentials plus the UI cookies a browser would attach (this and another instance's)
      await fetch(`${proxy.url}${path}`, {
        method: "POST",
        headers: {
          ...base,
          "x-api-key": "sk-ant-provider",
          authorization: "Bearer sk-provider-bearer",
          cookie: `a=1; kvdiff_token_${proxy.port}=${proxy.accessToken}; kvdiff_token_9=x; b=2`,
        },
        body,
      });
      // 2. the UI token sent as a bearer credential, with only UI cookies
      await fetch(`${proxy.url}${path}`, {
        method: "POST",
        headers: { ...base, authorization: `Bearer ${proxy.accessToken}`, cookie: `kvdiff_token_${proxy.port}=${proxy.accessToken}` },
        body,
      });
      await proxy.drainRecordings(2000);
      expect(seen).toHaveLength(2);
      expect(seen[0]["x-api-key"]).toBe("sk-ant-provider");
      expect(seen[0].authorization).toBe("Bearer sk-provider-bearer");
      expect(seen[0].cookie).toBe("a=1; b=2");
      expect(seen[1].authorization).toBeUndefined();
      expect(seen[1].cookie).toBeUndefined();
      expect(JSON.stringify(seen)).not.toContain(proxy.accessToken);
    }
  );

  it("non-loopback binds keep the Host check instead of allowing every Host", async () => {
    const proxy = await startProxy("0.0.0.0");
    const auth = { Authorization: `Bearer ${proxy.accessToken}` };
    expect((await send(proxy.port, "/__kvdiff/api/sessions", { ...auth, Host: `evil.example:${proxy.port}` })).status).toBe(403);
    expect((await send(proxy.port, "/__kvdiff/api/sessions", { ...auth, Host: `127.0.0.1:${proxy.port}` })).status).toBe(200);
    expect((await send(proxy.port, "/__kvdiff/api/sessions", { Host: `127.0.0.1:${proxy.port}` })).status).toBe(401);
  });

  it("token file helpers write a user-only file and remove it only while it holds this launch's token", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-token-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "nested", "ui-token");
    writeAccessTokenFile(file, "tok-a");
    expect(readFileSync(file, "utf8").trim()).toBe("tok-a");
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    removeAccessTokenFile(file, "tok-b");
    expect(existsSync(file)).toBe(true);
    removeAccessTokenFile(file, "tok-a");
    expect(existsSync(file)).toBe(false);
    expect(tokensMatch("abc", "abc")).toBe(true);
    expect(tokensMatch("abc", "abd")).toBe(false);
    expect(tokensMatch("", "abc")).toBe(false);
  });

  it("--demo prints the tokenized UI link, writes the token file for scripts, and removes it on shutdown", async () => {
    const home = mkdtempSync(join(tmpdir(), "kvdiff-home-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const lines: string[] = [];
    let release!: () => void;
    const shutdown = new Promise<void>((r) => (release = r));
    let ready!: () => void;
    const started = new Promise<void>((r) => (ready = r));
    const log = (msg: string) => {
      lines.push(msg);
      if (msg.includes("?token=")) ready();
    };
    const run = main(["--demo", "--port", "0"], { ...process.env, KVDIFF_HOME: home }, {
      log,
      untilShutdown: () => shutdown,
      isInteractive: () => true,
    });
    await started;
    const link = lines.find((l) => l.includes("?token="))!;
    const m = /http:\/\/127\.0\.0\.1:(\d+)\/\?token=([A-Za-z0-9_-]+)/.exec(link);
    expect(m).not.toBeNull();
    const port = Number(m![1]);
    const tokenFile = join(home, `ui-token-${port}`);
    const token = readFileSync(tokenFile, "utf8").trim();
    expect(m![2]).toBe(token);
    expect(lines.join("\n")).toContain(tokenFile);
    const res = await send(port, "/__kvdiff/api/sessions", {
      Host: `127.0.0.1:${port}`,
      Authorization: `Bearer ${token}`,
    });
    expect(res.status).toBe(200);
    expect(res.body).toContain("demo-claude-mcp");
    release();
    await run;
    expect(existsSync(tokenFile)).toBe(false);
  });
});
