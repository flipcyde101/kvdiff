import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type http from "node:http";

/** Query parameter carrying the access token on the link kvdiff prints at startup. */
export const TOKEN_QUERY_PARAM = "token";

/** Message returned with every 401 from the session API. */
export const UNAUTHORIZED_MESSAGE =
  "kvdiff session API needs the access token. Open the link kvdiff printed when it started " +
  "(http://<host>:<port>/?token=...), or send 'Authorization: Bearer <token>' using the token " +
  "from the ui-token-<port> file (ui-token-<host>-<port> for a --host other than 127.0.0.1) " +
  "kvdiff wrote at startup (in ~/.kvdiff or $KVDIFF_HOME).";

/** Per-launch random access token: 32 random bytes, base64url (43 characters). */
export function generateAccessToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Constant-time token comparison; hashing first keeps the comparison length-independent. */
export function tokensMatch(candidate: string | null | undefined, expected: string): boolean {
  if (typeof candidate !== "string" || candidate.length === 0 || expected.length === 0) return false;
  const a = createHash("sha256").update(candidate, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

/**
 * Cookie name scoped to the listener port. Browsers do not separate cookies by port, so two
 * kvdiff instances on 127.0.0.1 would otherwise overwrite each other's session cookie.
 */
export function accessCookieName(port: number): string {
  return `kvdiff_token_${port}`;
}

/** Root of the session API: the only routes that need the token, so the only ones the cookie is for. */
export const SESSION_API_PATH = "/__kvdiff/api";

/**
 * The cookie is limited to the session API's path (N02). Browsers key cookies by host name and
 * ignore the port, so with `Path=/` the token would go to every other server on this host name
 * (a dev server on another port, and whatever it logs or proxies to) with every request.
 */
export function buildAccessCookie(port: number, token: string): string {
  return `${accessCookieName(port)}=${token}; HttpOnly; SameSite=Strict; Path=${SESSION_API_PATH}`;
}

/**
 * Every value the Cookie header carries under `name`. There can be more than one: cookies ignore
 * the port, so another server on this host name can set a cookie with kvdiff's name, and a browser
 * sends the one with the longer path first. Reading only the first would let that server lock the
 * page out of its own session API (N02).
 */
function readCookies(header: string | string[] | undefined, name: string): string[] {
  const raw = Array.isArray(header) ? header.join("; ") : header ?? "";
  const values: string[] = [];
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) values.push(part.slice(eq + 1).trim());
  }
  return values;
}

function readBearer(header: string | string[] | undefined): string | null {
  const raw = (Array.isArray(header) ? header[0] : header ?? "").trim();
  const m = /^Bearer\s+(\S+)$/i.exec(raw);
  return m ? m[1] : null;
}

/** True when the request carries the access token as the port-scoped cookie or a Bearer header. */
export function isAuthorizedRequest(req: http.IncomingMessage, token: string, port: number): boolean {
  if (tokensMatch(readBearer(req.headers.authorization), token)) return true;
  return readCookies(req.headers.cookie, accessCookieName(port)).some((value) => tokensMatch(value, token));
}

/**
 * Write the token to a file only the current user can read (0600 on POSIX; on Windows the file
 * lives in the user profile, which is already private to the user).
 */
export function writeAccessTokenFile(path: string, token: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    writeFileSync(path, `${token}\n`, { encoding: "utf8", mode: 0o600 });
    return;
  }
  // Neon V16: a new file only this user can read, renamed over the path. Writing in place left an
  // existing world-readable file holding the token until a chmod, and followed a symlink there.
  const tmp = join(dirname(path), `.ui-token-${randomBytes(8).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, `${token}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Remove the token file on shutdown, but only if it still holds this launch's token. */
export function removeAccessTokenFile(path: string, token: string): void {
  try {
    if (readFileSync(path, "utf8").trim() !== token) return;
    rmSync(path, { force: true });
  } catch {
    // already gone or unreadable: nothing to clean up
  }
}
