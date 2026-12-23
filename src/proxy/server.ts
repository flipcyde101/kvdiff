import http from "node:http";
import https from "node:https";
import {
  brotliDecompressSync,
  createBrotliDecompress,
  createGunzip,
  createInflate,
  gunzipSync,
  inflateRawSync,
  inflateSync,
} from "node:zlib";
import type { Transform } from "node:stream";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { hostname as osHostname, networkInterfaces } from "node:os";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import type { KvStore } from "../store.js";
import { stripTrailingSlashes } from "../strings.js";
import type { CacheDiagnosis, GenerationStatus, LocationUnavailableReason, ProviderKind, TokenUsage, TurnRecord } from "../types.js";
import { detectProvider } from "../providers/detect.js";
import type { StreamOutcome } from "../providers/anthropic.js";
import { extractGeminiModel } from "../providers/gemini.js";
import { cacheTtlMs, cacheTtlPolicy, diagnoseCacheBreak } from "../diff/diagnose.js";
import { extractConversationFingerprint } from "../diff/thread.js";
import { acceptsPromptCacheKey, HEAL_SKIPPED_PREFIX, healOperationForRoute, healRequestPayload, type HealOperation } from "../heal/canonicalize.js";
import { createUsageAccumulator, StreamingUsageSseParser } from "./sse.js";
import { extractResponseId } from "../providers/response-id.js";
import {
  buildAccessCookie,
  SESSION_API_PATH,
  generateAccessToken,
  isAuthorizedRequest,
  TOKEN_QUERY_PARAM,
  tokensMatch,
  UNAUTHORIZED_MESSAGE,
} from "./auth.js";
import { validateUpstreamUrl } from "./upstream-url.js";

const DEFAULT_MAX_REQUEST_BYTES = 32 * 1024 * 1024;
/** How long close() waits for in-flight turn recordings before closing the listener. */
const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;
/**
 * A Responses API continuation can arrive while its parent (named by previous_response_id) is
 * still being recorded. Recording the child waits at most this long for the parent's turn...
 */
const PARENT_RECORDING_WAIT_MS = 5_000;
/** ...and --heal-timestamps, which must pin against the parent's body before forwarding, this long. */
const PARENT_HEAL_WAIT_MS = 1_000;
const MINUTE_MS = 60_000;

export interface ProxyServerOptions {
  store: KvStore;
  port: number;
  host?: string;
  heal: boolean;
  /** Opt-in: inject a deterministic per-session prompt_cache_key on OpenAI requests when absent. */
  healCacheKey?: boolean;
  /** Opt-in: pin volatile ISO/clock timestamps in system prompts to the thread's baseline turn. */
  healTimestamps?: boolean;
  /** Privacy mode: do not persist raw request bodies in SQLite (keep rolling in-memory baselines only). */
  noStoreBody?: boolean;
  /** Cap request/decompression buffer size in bytes (default: 32 MiB). */
  maxRequestBytes?: number;
  defaultSessionId: string;
  upstreamAnthropic?: string;
  upstreamOpenAi?: string;
  upstreamOpenAiIsClientBase?: boolean;
  upstreamGemini?: string;
  upstreamLocal?: string;
  /**
   * Optional path clients put in front of the provider routes, e.g. `/gw` when clients call
   * `http://127.0.0.1:4318/gw/v1/chat/completions`. The path is forwarded as sent; it only lets
   * kvdiff recognize the generation route behind it.
   */
  routePrefix?: string;
  uiDir?: string;
  /**
   * Access token for the session API (`/__kvdiff/api/*`). Defaults to a fresh random token per
   * launch. Proxy traffic to providers never needs it.
   */
  accessToken?: string;
  onTurnRecorded?: (turn: TurnRecord) => void;
  /** Test seam for the self-target check (DNS, interfaces, host name). Defaults to the real ones. */
  selfTargetProbe?: SelfTargetProbe;
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".ttf": "font/ttf",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * Generation routes kvdiff records, matched against the whole request path (after an optional
 * configured route prefix), never by suffix:
 * - anthropic: `/v1/messages`
 * - openai: `[/v1]/chat/completions`, `[/v1]/responses`, `[/v1]/completions`
 * - local-openai: the OpenAI routes plus llama.cpp's native `/completion`
 * - gemini: `/{v1,v1beta,v1alpha}/models/<model>:{generateContent,streamGenerateContent}`, also with
 *   the Vertex AI `projects/<p>/locations/<l>/publishers/google/` segment before `models/`
 *   (Vertex AI's own beta version is `v1beta1`)
 */
const GENERATION_ROUTES: Record<ProviderKind, RegExp> = {
  anthropic: /^\/v1\/messages$/,
  openai: /^(?:\/v1)?\/(?:chat\/completions|responses|completions)$/,
  "local-openai": /^(?:\/v1)?\/(?:chat\/completions|responses|completions)$|^\/completion$/,
  gemini:
    /^\/v1(?:beta1?|alpha)?\/(?:projects\/[^/]+\/locations\/[^/]+\/publishers\/google\/)?models\/[^/:]+:(?:generateContent|streamGenerateContent)$/,
};

/**
 * Paths only Google's APIs have, whatever the method: anything under an API version of Google's
 * own (`/v1beta`, `/v1beta1`, `/v1alpha`: model methods, cached contents, files, model lists,
 * Gemini's OpenAI-compatible surface), and a Vertex AI resource on `/v1`
 * (`/v1/projects/<p>/locations/...`, whoever the publisher; S15: the location list and a bare
 * location `/v1/projects/<p>/locations/<l>` included). OpenAI, Anthropic and the local servers
 * have neither. R01: matching only model methods here sent a Google OAuth client's other calls,
 * Bearer token included, to the OpenAI upstream.
 */
const GOOGLE_ONLY_ROUTE = /^\/v1(?:beta1?|alpha)(?:\/|$)|^\/v1\/projects\/[^/]+\/locations(?:\/|$)/;

/**
 * A model method call on `/v1/`, the version Google shares with the OpenAI-compatible APIs. There
 * `GET` and `DELETE /v1/models/<id>` name a model, and an id can have this very shape (a local
 * server's `llama3:latest`), so the path alone does not say whose it is. Google's method calls are
 * POST requests, and no OpenAI-compatible API has a POST below `/v1/models/`.
 */
const GOOGLE_V1_METHOD_ROUTE = /^\/v1\/models\/[^/:]+:[A-Za-z]+$/;

function normalizeRoutePrefix(prefix: string | undefined): string {
  const trimmed = stripTrailingSlashes((prefix ?? "").trim());
  if (!trimmed) return "";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

/**
 * True when `pathname` is one of the provider's generation routes. `routePrefix` is an optional
 * path that clients put in front of the routes (e.g. `/gw` for `/gw/v1/chat/completions`).
 */
export function isGenerationEndpoint(provider: ProviderKind, pathname: string, routePrefix?: string): boolean {
  return GENERATION_ROUTES[provider].test(generationPath(pathname, routePrefix));
}

/** The request path with trailing slashes and the configured route prefix removed. */
function generationPath(pathname: string, routePrefix?: string): string {
  let clean = stripTrailingSlashes(pathname) || "/";
  const prefix = normalizeRoutePrefix(routePrefix);
  if (prefix && clean.startsWith(`${prefix}/`)) clean = clean.slice(prefix.length);
  return clean;
}

/**
 * The provider a request is for, which decides the upstream it (and its credentials) go to.
 * N14: read from the path WITHOUT the configured route prefix, and a path only Google's APIs have
 * is Gemini whatever the headers say. Vertex AI and OAuth clients authenticate with
 * `Authorization: Bearer`, not `x-goog-api-key`; behind a route prefix, on `/v1alpha/` or on a
 * Vertex AI path such a request was taken for OpenAI and sent, token included, to the OpenAI
 * upstream. Every other path is left to `detectProvider` (path and credential headers), so that
 * a request for an OpenAI-compatible model whose id looks like a method call keeps its key there.
 */
export function requestProvider(
  method: string | undefined,
  pathname: string,
  headers: http.IncomingHttpHeaders,
  opts: Pick<ProxyServerOptions, "routePrefix" | "upstreamLocal">
): ProviderKind {
  const route = generationPath(pathname, opts.routePrefix);
  if (GOOGLE_ONLY_ROUTE.test(route)) return "gemini";
  if (GOOGLE_V1_METHOD_ROUTE.test(route)) {
    if (method === "POST") return "gemini";
    // R01: not a method call, so the path says nothing about whose it is (`GET` of a model id
    // like `tuned:generateContent`); only the credential headers decide.
    return detectByMethod("/", headers, Boolean(opts.upstreamLocal), method);
  }
  // R01 part 3: the method goes along, so only a POST counts as a Gemini generation.
  return detectByMethod(route, headers, Boolean(opts.upstreamLocal), method);
}

/**
 * detectProvider with the request method as its fourth argument (R01 part 3). Typed here so the
 * call also compiles against a detectProvider that does not take the method yet.
 */
const detectByMethod: (
  urlPath: string,
  headers: Record<string, string | string[] | undefined>,
  isLocalUpstream: boolean,
  method?: string
) => ProviderKind = detectProvider;

function normalizeIncomingUrl(rawUrl: string): { pathname: string; search: string; normalized: string } {
  const qIdx = rawUrl.indexOf("?");
  const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  const search = qIdx >= 0 ? rawUrl.slice(qIdx) : "";
  // Collapse leading duplicate slashes so `//v1/messages` can never override upstream host
  let pathname = rawPath.replace(/^\/+/, "/");
  // Collapse accidental `/v1/v1/...` from OPENAI_BASE_URL=.../v1 + client `/v1/...`
  pathname = pathname.replace(/^\/v1\/v1(\/|$)/, "/v1$1");
  return { pathname, search, normalized: `${pathname}${search}` };
}

function decodeQueryKey(segment: string): string {
  const eqIdx = segment.indexOf("=");
  const rawKey = eqIdx >= 0 ? segment.slice(0, eqIdx) : segment;
  try {
    return decodeURIComponent(rawKey.replace(/\+/g, " "));
  } catch {
    return rawKey;
  }
}

function mergeUpstreamSearch(baseSearch: string, requestSearch: string): string {
  const rawBase = baseSearch.startsWith("?") ? baseSearch.slice(1) : baseSearch;
  const rawReq = requestSearch.startsWith("?") ? requestSearch.slice(1) : requestSearch;
  if (!rawBase) return requestSearch;
  if (!rawReq) return baseSearch;

  const baseSegments = rawBase.split("&").filter(Boolean);
  const reqSegments = rawReq.split("&").filter(Boolean);
  if (baseSegments.length === 0) return requestSearch;
  if (reqSegments.length === 0) return baseSearch;

  const reqKeys = new Set(reqSegments.map(decodeQueryKey));
  const keptBase = baseSegments.filter((seg) => !reqKeys.has(decodeQueryKey(seg)));
  return `?${[...keptBase, ...reqSegments].join("&")}`;
}

function buildUpstreamUrl(upstreamBase: string, pathname: string, search: string, isClientBase = false): URL {
  const base = new URL(upstreamBase);
  const baseSearch = base.search;
  const basePath = stripTrailingSlashes(base.pathname);
  let reqPath = pathname;

  // A captured client base already contains its complete API prefix; `/v1`
  // belongs to our injected localhost base, not necessarily the upstream.
  // Explicit upstream flags retain the existing overlapping-/v1 behavior.
  if ((isClientBase || basePath.endsWith("/v1")) && (reqPath === "/v1" || reqPath.startsWith("/v1/"))) {
    reqPath = reqPath.slice(3) || "/";
  }

  const joinedPath = `${basePath}${reqPath.startsWith("/") ? reqPath : `/${reqPath}`}`.replace(/\/{2,}/g, "/");
  base.pathname = joinedPath;
  base.search = mergeUpstreamSearch(baseSearch, search);
  return base;
}

function unwrapIpv4MappedHost(host: string): string {
  if (!host.startsWith("::ffff:")) return host;
  const v4Part = host.slice(7);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(v4Part)) {
    return v4Part;
  }
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v4Part);
  if (!hexMatch) return host;
  const hi = Number.parseInt(hexMatch[1], 16);
  const lo = Number.parseInt(hexMatch[2], 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function normalizeHostLiteral(rawHost: string): string {
  const trimmed = rawHost.trim();
  if (!trimmed) return "";
  const unbracketed =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  const lowered = unbracketed.toLowerCase();
  const withoutTrailingDot = lowered.endsWith(".") ? lowered.slice(0, -1) : lowered;
  const withoutZone = withoutTrailingDot.includes(":")
    ? withoutTrailingDot.split("%")[0]
    : withoutTrailingDot;
  if (!withoutZone) return "";
  let canonical = withoutZone;
  try {
    const parsedHost = new URL(
      withoutZone.includes(":") ? `http://[${withoutZone}]` : `http://${withoutZone}`
    ).hostname;
    canonical =
      parsedHost.startsWith("[") && parsedHost.endsWith("]")
        ? parsedHost.slice(1, -1)
        : parsedHost;
  } catch {
    // Keep normalized literal if not a URL-parseable host
  }
  return unwrapIpv4MappedHost(canonical);
}

function isIpv4Loopback(host: string): boolean {
  if (!/^127(?:\.\d{1,3}){3}$/.test(host)) return false;
  return host.split(".").every((octet) => Number(octet) <= 255);
}

function isLoopbackHost(host: string): boolean {
  const norm = normalizeHostLiteral(host);
  return norm === "localhost" || norm === "::1" || isIpv4Loopback(norm);
}

function isWildcardOrLoopbackHost(host: string): boolean {
  return (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1" ||
    isIpv4Loopback(host)
  );
}

function canReachListenerHost(targetHost: string, listenerHost: string): boolean {
  if (targetHost === listenerHost) return true;
  if (targetHost === "localhost" || targetHost === "0.0.0.0" || targetHost === "::") {
    return isWildcardOrLoopbackHost(listenerHost);
  }
  if (listenerHost === "localhost") return targetHost === "::1" || isIpv4Loopback(targetHost);
  if (listenerHost === "0.0.0.0") return isIpv4Loopback(targetHost);
  if (listenerHost === "::") return isWildcardOrLoopbackHost(targetHost);
  return false;
}

function hostsCanShareListener(targetHost: string, listenerHosts: readonly string[]): boolean {
  const th = normalizeHostLiteral(targetHost);
  if (!th) return false;
  return listenerHosts.some((rawLh) => {
    const lh = normalizeHostLiteral(rawLh);
    return Boolean(lh) && canReachListenerHost(th, lh);
  });
}

/** How the self-target check sees this machine. Defaults use DNS and the OS; tests can inject. */
export interface SelfTargetProbe {
  /**
   * Resolve a host name to addresses (default: DNS, 2 s budget); null when the lookup failed or
   * timed out, so the caller knows the host was NOT verified.
   */
  lookup?: (hostname: string) => Promise<string[] | null>;
  /** This machine's interface addresses (default: os.networkInterfaces()). */
  interfaceAddresses?: () => Array<{ address: string; family: "IPv4" | "IPv6" }>;
  /** This machine's host name (default: os.hostname()). */
  hostname?: () => string;
}

const SELF_TARGET_LOOKUP_TIMEOUT_MS = 2_000;
/** A15: how long a self-target refusal of a first-use check is kept before the name is checked again. */
export const SELF_TARGET_RECHECK_MS = 30_000;

async function defaultLookup(hostname: string): Promise<string[] | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const found = await Promise.race([
      dnsLookup(hostname, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("lookup timed out")), SELF_TARGET_LOOKUP_TIMEOUT_MS);
      }),
    ]);
    return found.map((a) => a.address);
  } catch {
    // Not resolved: the upstream is unverified, not proven safe (it may resolve later).
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function defaultInterfaceAddresses(): Array<{ address: string; family: "IPv4" | "IPv6" }> {
  const out: Array<{ address: string; family: "IPv4" | "IPv6" }> = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const iface of list ?? []) {
      out.push({ address: iface.address, family: iface.family === "IPv6" ? "IPv6" : "IPv4" });
    }
  }
  return out;
}

/**
 * First configured upstream that would send requests back into this listener, or null. An upstream
 * loops when its port is the listener port and its host is the listener address, a loopback name
 * the listener answers, or, for a wildcard listener (0.0.0.0, ::), any of this machine's interface
 * addresses or its host name. Host names are resolved (DNS) before comparing, so an alias that
 * points at this machine is caught too.
 */
export async function findSelfTargetUpstream(
  upstreams: ReadonlyArray<{ label: string; url: string | undefined }>,
  listenerHosts: readonly string[],
  listenerPort: number,
  probe: SelfTargetProbe = {},
  /** Filled with upstreams on the listener port whose host name could not be resolved. */
  unresolved?: Array<{ label: string; url: string }>
): Promise<{ label: string; url: string } | null> {
  if (listenerPort <= 0) return null;
  const lookup = probe.lookup ?? defaultLookup;
  const listeners = listenerHosts.map(normalizeHostLiteral).filter(Boolean);
  const anyV6 = listeners.includes("::");
  const anyV4 = anyV6 || listeners.includes("0.0.0.0");
  const localAddresses = new Set<string>();
  let localHostname = "";
  if (anyV4) {
    for (const iface of (probe.interfaceAddresses ?? defaultInterfaceAddresses)()) {
      // 0.0.0.0 accepts IPv4 only; :: is dual-stack.
      if (iface.family === "IPv4" || anyV6) {
        const n = normalizeHostLiteral(iface.address);
        if (n) localAddresses.add(n);
      }
    }
    localHostname = normalizeHostLiteral((probe.hostname ?? osHostname)());
  }
  const reaches = (candidate: string) =>
    localAddresses.has(candidate) || hostsCanShareListener(candidate, listeners);

  for (const { label, url } of upstreams) {
    if (!url) continue;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    const targetPort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    if (targetPort !== listenerPort) continue;
    const target = normalizeHostLiteral(parsed.hostname);
    if (!target) continue;
    if (reaches(target) || (localHostname && target === localHostname)) return { label, url };
    if (isIP(target) === 0 && target !== "localhost") {
      const addresses = await lookup(target);
      if (addresses === null) {
        unresolved?.push({ label, url });
        continue;
      }
      for (const address of addresses) {
        const n = normalizeHostLiteral(address);
        if (n && reaches(n)) return { label, url };
      }
    }
  }
  return null;
}

/**
 * Upstream for error and log text: provider label plus scheme://host:port only. Userinfo, path,
 * query string and fragment are dropped because they can carry credentials (e.g. `?api-key=`).
 */
export function describeUpstreamForLog(label: string, url: string): string {
  try {
    const origin = new URL(url).origin;
    return `${label} upstream ${origin === "null" ? "(non-HTTP URL)" : origin}`;
  } catch {
    return `${label} upstream (invalid URL)`;
  }
}

function selfTargetError(loop: { label: string; url: string }, listenerHost: string, listenerPort: number): Error {
  return new Error(
    `Refusing self-target ${describeUpstreamForLog(loop.label, loop.url)}: it reaches this kvdiff listener ` +
      `(${listenerHost}:${listenerPort}), so requests would loop. Point --upstream-${loop.label} ` +
      `(or the inherited base URL) at the real provider, or run kvdiff on another --port.`
  );
}

/**
 * Throws for an upstream that loops back to this listener. Returns the upstreams whose host
 * name could not be resolved now: they are not proven safe and must be checked before first use.
 */
async function assertNoSelfTargetUpstream(
  upstreams: ReadonlyArray<{ label: string; url: string | undefined }>,
  listenerHosts: readonly string[],
  listenerPort: number,
  probe: SelfTargetProbe
): Promise<Array<{ label: string; url: string }>> {
  const unresolved: Array<{ label: string; url: string }> = [];
  const loop = await findSelfTargetUpstream(upstreams, listenerHosts, listenerPort, probe, unresolved);
  if (loop) throw selfTargetError(loop, listenerHosts[0], listenerPort);
  return unresolved;
}

/** R21: an address only, as Host and Origin carry it: no user info, path, query or fragment. */
const NOT_IN_AUTHORITY = /[@/?#\\\s]/;

function parseHostAndPort(raw: string, defaultPort: number): { hostname: string; port: number } | null {
  if (NOT_IN_AUTHORITY.test(raw)) return null;
  try {
    const parsed = new URL(`http://${raw}`);
    const port = parsed.port ? Number(parsed.port) : defaultPort;
    return { hostname: normalizeHostLiteral(parsed.hostname), port };
  } catch {
    return null;
  }
}

/**
 * Exact hostnames the UI and session API answer to: the bound host, plus the loopback names when
 * the listener is loopback or a wildcard, plus this machine's interface addresses and hostname for
 * wildcard binds. The port must always equal the bound port. Anything else (DNS rebinding names,
 * other loopback aliases, other ports) is refused.
 */
function buildAllowedHostnames(listenerHost: string): Set<string> {
  const names = new Set<string>();
  const add = (h: string) => {
    const n = normalizeHostLiteral(h);
    if (n) names.add(n);
  };
  const norm = normalizeHostLiteral(listenerHost);
  const wildcard = norm === "0.0.0.0" || norm === "::";
  if (!wildcard) add(listenerHost);
  if (wildcard || isLoopbackHost(listenerHost)) {
    add("localhost");
    add("127.0.0.1");
    add("::1");
  }
  if (wildcard) {
    for (const list of Object.values(networkInterfaces())) {
      for (const iface of list ?? []) add(iface.address);
    }
    add(osHostname());
  }
  return names;
}

function isAllowedInternalRequest(
  req: http.IncomingMessage,
  allowedHostnames: ReadonlySet<string>,
  listenerPort: number
): boolean {
  const rawHost = (Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host ?? "").trim();
  const hostInfo = rawHost ? parseHostAndPort(rawHost, 80) : null;
  if (!hostInfo || hostInfo.port !== listenerPort || !allowedHostnames.has(hostInfo.hostname)) {
    return false;
  }
  const originHeader = req.headers.origin;
  const origin = (Array.isArray(originHeader) ? originHeader[0] : originHeader ?? "").trim();
  if (origin.length > 0) {
    // R21: a serialized origin is the scheme and the address, nothing after it.
    if (!origin.toLowerCase().startsWith("http://") || NOT_IN_AUTHORITY.test(origin.slice("http://".length))) return false;
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      return false;
    }
    if (parsedOrigin.protocol !== "http:") return false;
    const originPort = parsedOrigin.port ? Number(parsedOrigin.port) : 80;
    // Same-origin only: the page's origin must be exactly the origin this request was addressed
    // to (scheme, host and port), not merely another name the listener also answers to.
    if (originPort !== hostInfo.port || normalizeHostLiteral(parsedOrigin.hostname) !== hostInfo.hostname) {
      return false;
    }
  }
  return true;
}

/** Turn common listen failures into a message that says what happened and what to do next. */
function explainListenError(err: NodeJS.ErrnoException, host: string, port: number): Error {
  if (err.code === "EADDRINUSE") {
    return new Error(
      `Port ${port} is already in use on ${host}. Another kvdiff (or another app) may be running there. ` +
        `Stop it, or start kvdiff on a free port with --port <n> (--port 0 picks any free port).`
    );
  }
  if (err.code === "EACCES") {
    return new Error(
      `Permission denied to listen on ${host}:${port}. Use a port above 1024 with --port <n>.`
    );
  }
  if (err.code === "EADDRNOTAVAIL") {
    return new Error(`Address ${host} is not available on this machine. Check --host.`);
  }
  return err;
}

/**
 * Stop listening and cut every connection, so the returned promise always settles (N06).
 * http.Server.close() alone waits for each connection to finish, and a request still in flight
 * (an abandoned stream, an upstream that never answers, another client) does not finish by itself.
 * Callers drain what they want kept first; cutting a client's connection also ends its upstream
 * request.
 */
function closeListener(server: http.Server): Promise<void> {
  return new Promise<void>((resolveClose) => {
    server.close(() => resolveClose());
    server.closeAllConnections();
  });
}

async function listenAndVerifyProxyServer(
  server: http.Server,
  host: string,
  port: number,
  upstreams: ReadonlyArray<{ label: string; url: string | undefined }>,
  probe: SelfTargetProbe
): Promise<{ port: number; listenerHosts: string[]; unresolved: Array<{ label: string; url: string }> }> {
  // Bind first: an occupied port is reported as such (not as a loop to whatever owns it). The
  // self-target check below then sees the exact bound address and port.
  await new Promise<void>((resolveListen, reject) => {
    const onError = (err: NodeJS.ErrnoException) => reject(explainListenError(err, host, port));
    server.once("error", onError);
    // R07: "[::1]" is how a URL writes the address; listen() needs it without the brackets, or it
    // looks the text up as a name (ENOTFOUND outside Windows).
    const listenHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    server.listen(port, listenHost, () => {
      server.off("error", onError);
      resolveListen();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    await closeListener(server);
    throw new Error("Failed to resolve listening port");
  }

  const listenerHosts = [host, addr.address];
  try {
    const unresolved = await assertNoSelfTargetUpstream(upstreams, listenerHosts, addr.port, probe);
    return { port: addr.port, listenerHosts, unresolved };
  } catch (err) {
    await closeListener(server);
    throw err;
  }
}

/**
 * Outcome of decoding a body by its Content-Encoding. Only `identity` and `decoded` carry text
 * kvdiff may inspect; for the others the body is forwarded unchanged and never read as prompt text.
 * `reason` is a stable code for logs (callers prefix it with `request_` or `response_`).
 */
export type DecodeResult =
  | { status: "identity"; body: Buffer }
  | { status: "decoded"; body: Buffer }
  | { status: "unsupported"; reason: "encoding_unsupported"; encoding: string }
  | { status: "corrupt"; reason: "decode_corrupt"; encoding: string }
  | { status: "too_large"; reason: "decoded_too_large"; encoding: string; limit: number };

const DECODERS: Record<string, (buf: Buffer, maxOutputLength: number) => Buffer> = {
  gzip: (b, max) => gunzipSync(b, { maxOutputLength: max }),
  "x-gzip": (b, max) => gunzipSync(b, { maxOutputLength: max }),
  br: (b, max) => brotliDecompressSync(b, { maxOutputLength: max }),
  deflate: (b, max) => {
    try {
      return inflateSync(b, { maxOutputLength: max });
    } catch (err) {
      // Some clients send raw DEFLATE without the zlib wrapper.
      if ((err as NodeJS.ErrnoException).code !== "Z_DATA_ERROR") throw err;
      return inflateRawSync(b, { maxOutputLength: max });
    }
  },
};

function parseContentEncodings(encodingHeader: string | string[] | undefined): string[] {
  const raw = Array.isArray(encodingHeader) ? encodingHeader.join(",") : encodingHeader ?? "";
  return raw
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e && e !== "identity");
}

/** Decode a body by its Content-Encoding list (applied in order, so decoded in reverse). */
export function decodeBody(
  buf: Buffer,
  encodingHeader: string | string[] | undefined,
  maxOutputLength = DEFAULT_MAX_REQUEST_BYTES
): DecodeResult {
  const encodings = parseContentEncodings(encodingHeader);
  if (encodings.length === 0 || buf.length === 0) return { status: "identity", body: buf };
  const encoding = encodings.join(", ");
  if (encodings.some((e) => !DECODERS[e])) {
    return { status: "unsupported", reason: "encoding_unsupported", encoding };
  }
  let body = buf;
  try {
    for (const enc of [...encodings].reverse()) {
      body = DECODERS[enc](body, maxOutputLength);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
      return { status: "too_large", reason: "decoded_too_large", encoding, limit: maxOutputLength };
    }
    return { status: "corrupt", reason: "decode_corrupt", encoding };
  }
  return { status: "decoded", body };
}

function logSkippedInspection(what: string, code: string, detail: string): void {
  try {
    process.stderr.write(`[kvdiff] ${what}: inspection skipped (${code}; ${detail}). Forwarded unchanged.\n`);
  } catch {
    // stderr may already be closed during shutdown
  }
}

/** The --heal-timestamps baseline lookup failed: the clock is forwarded as sent, other healing still applies (T11). */
function logPinSkipped(what: string, detail: string): void {
  try {
    process.stderr.write(`[kvdiff] ${what}: baseline lookup failed (heal_baseline_lookup_failed; ${detail}); timestamps are not pinned for this request.\n`);
  } catch {
    // stderr may already be closed during shutdown
  }
}

function logParentWait(pathname: string, waitedMs: number, consequence: string): void {
  try {
    process.stderr.write(
      `[kvdiff] POST ${pathname}: the previous_response_id parent was still being recorded after ${waitedMs} ms; ${consequence}.\n`
    );
  } catch {
    // stderr may already be closed during shutdown
  }
}

function describeDecodeFailure(r: Exclude<DecodeResult, { status: "identity" | "decoded" }>): string {
  if (r.status === "too_large") return `content-encoding ${r.encoding} decodes past ${r.limit} bytes`;
  if (r.status === "corrupt") return `content-encoding ${r.encoding} did not decode`;
  return `content-encoding ${r.encoding} is not supported`;
}

/**
 * Streaming decoder for a compressed SSE response: `null` for an identity stream, `"unsupported"`
 * when kvdiff cannot decode it (unknown or stacked encodings), so its bytes are never parsed.
 * R03: Node applies zlib's `maxOutputLength` only to its one-shot helpers, never to these
 * streams, so the caller caps the output by counting the decoded bytes.
 */
function createStreamingDecompressor(encodingHeader: string | string[] | undefined): Transform | null | "unsupported" {
  const encodings = parseContentEncodings(encodingHeader);
  if (encodings.length === 0) return null;
  if (encodings.length > 1) return "unsupported";
  const enc = encodings[0];
  if (enc === "gzip" || enc === "x-gzip") return createGunzip();
  if (enc === "br") return createBrotliDecompress();
  if (enc === "deflate") return createInflate();
  return "unsupported";
}

function readStreamToBuffer(
  req: http.IncomingMessage,
  maxBytes = DEFAULT_MAX_REQUEST_BYTES
): Promise<{ buf: Buffer; truncated: boolean }> {
  return new Promise((resolveBuf, reject) => {
    // R02: a request that closed before this read began never emits `end` or `error`, so the
    // read would wait forever.
    if (req.destroyed || req.errored) {
      reject(new Error("the client closed the request before its body was read"));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let truncated = false;
    req.on("close", () => {
      if (!req.complete) reject(new Error("the client closed the request before its body was complete"));
    });
    req.on("data", (c) => {
      const chunk = Buffer.isBuffer(c) ? c : Buffer.from(c);
      if (total + chunk.length <= maxBytes) {
        chunks.push(chunk);
        total += chunk.length;
      } else {
        truncated = true;
      }
    });
    req.on("end", () => resolveBuf({ buf: Buffer.concat(chunks), truncated }));
    req.on("error", reject);
  });
}

function safeParseJsonObject(buf: Buffer): Record<string, unknown> | null {
  if (buf.length === 0) return null;
  try {
    const parsed = JSON.parse(buf.toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** OpenAI-compatible routes whose streams carry indexed choices (chat/completions, legacy completions). */
function hasChoiceStream(provider: ProviderKind, generationRoute: string): boolean {
  if (provider !== "openai" && provider !== "local-openai") return false;
  return /^(?:\/v1)?\/(?:chat\/completions|completions)$/.test(generationRoute);
}

/**
 * How many prompts a legacy completions request carries: a string, a token array or no `prompt`
 * (the API's default) is one; an array of strings or of token arrays is one each. Null when the
 * member is something else (empty, mixed), so that no expectation is made instead of a wrong one.
 */
function promptBatchSize(prompt: unknown): number | null {
  if (prompt === undefined || typeof prompt === "string") return 1;
  if (!Array.isArray(prompt) || prompt.length === 0) return null;
  if (prompt.every((p) => typeof p === "number")) return 1;
  return prompt.every((p) => typeof p === "string") || prompt.every((p) => Array.isArray(p)) ? prompt.length : null;
}

/**
 * The number of choices a chat/completions or legacy completions request asked for, one included,
 * or null when it is unknown (not a choice route, no readable request, an unreadable prompt batch).
 * Chat: `n` (default 1). Legacy completions: `n` for each prompt of the request (a batch of two
 * prompts with `n: 2` returns four choices, indexes 0 to 3). A buffered reply must carry exactly
 * that many (M3; round 9: a single-choice request is a known count of one, so two choices to it
 * are not a complete reply).
 */
export function expectedChoiceCount(
  provider: ProviderKind,
  generationRoute: string,
  reqObj: Record<string, unknown> | null
): number | null {
  if (!hasChoiceStream(provider, generationRoute) || reqObj === null) return null;
  const n = reqObj.n;
  const perPrompt = typeof n === "number" && Number.isInteger(n) && n > 1 ? n : 1;
  const prompts = /(?:^|\/)chat\/completions$/.test(generationRoute) ? 1 : promptBatchSize(reqObj.prompt);
  if (prompts === null) return null;
  return perPrompt * prompts;
}

/**
 * The stream accumulator's convention: the expected choice count when more than one, otherwise
 * null (a stream of one choice ends on that choice's finish, as without an expectation). The
 * accumulator waits for that many choices to finish before a stream without [DONE] counts as
 * complete.
 */
export function requestedChoiceCount(
  provider: ProviderKind,
  generationRoute: string,
  reqObj: Record<string, unknown> | null
): number | null {
  const total = expectedChoiceCount(provider, generationRoute, reqObj);
  return total !== null && total > 1 ? total : null;
}

function extractModelFromRequest(
  provider: ProviderKind,
  urlPath: string,
  parsedObj: Record<string, unknown> | null
): string {
  if (provider === "gemini") {
    return extractGeminiModel(urlPath);
  }
  if (parsedObj && typeof parsedObj.model === "string" && parsedObj.model.trim()) {
    return parsedObj.model.trim();
  }
  return `${provider}-unknown`;
}

/**
 * What a buffered (non-SSE) 2xx response body says about the generation:
 * - `readable`: a JSON object (one whole response) or array (a Gemini JSON stream). An object's
 *   status follows the provider's own completion evidence for the recognized operation (see
 *   `bufferedObjectStatus`): a provider error object is provider_error, an explicit nonterminal
 *   state or an object without completion evidence is unterminated, anything else complete. An
 *   array keeps the stream's own outcome, as the SSE path does: complete only with its terminal
 *   chunk (finishReason / blockReason), else unterminated, or provider_error when a chunk carried
 *   an error.
 * - `malformed`: not JSON, cut off (including past the inspection buffer), empty, or a JSON
 *   scalar. Nothing reliable about usage or completion can be read from it.
 * `generationRoute` is the provider route without the proxy's route prefix (see
 * `healOperationForRoute`); without it, the evidence of whichever operation the body's shape
 * shows is read. `requestedChoices` is the number of choices the request asked for, one included
 * (see `expectedChoiceCount`); null or absent when it is unknown.
 */
export type ProviderBodyOutcome =
  | { kind: "readable"; payload: object; usage: TokenUsage; providerError: string | null; generationStatus: GenerationStatus }
  | { kind: "malformed" };

export function parseProviderBody(
  provider: ProviderKind,
  bodyText: string,
  generationRoute?: string,
  requestedChoices?: number | null
): ProviderBodyOutcome {
  let payload: unknown;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    return { kind: "malformed" };
  }
  if (payload === null || typeof payload !== "object") return { kind: "malformed" };
  const acc = createUsageAccumulator(provider);
  const items: unknown[] = Array.isArray(payload) ? payload : [payload];
  const isStream = Array.isArray(payload);
  // A JSON-array body is a stream: it is held to the requested choices, as an SSE stream is (Neon V07).
  if (isStream && typeof requestedChoices === "number" && requestedChoices > 1) acc.expectChoices?.(requestedChoices);
  for (const item of items) acc.push(item);
  const outcome = acc.outcome();
  const operation = generationRoute === undefined ? null : healOperationForRoute(provider, generationRoute);
  const generationStatus: GenerationStatus =
    outcome.providerError !== null
      ? "provider_error"
      : isStream
        ? generationStatusOf(outcome)
        : bufferedObjectStatus(provider, operation, payload as Record<string, unknown>, requestedChoices ?? null);
  return { kind: "readable", payload, usage: acc.finish(), providerError: outcome.providerError, generationStatus };
}

type JsonObj = Record<string, unknown>;
const asObj = (v: unknown): JsonObj | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as JsonObj) : null);
const isCount = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** `status` words that say a generation has not finished yet, on any operation (a known nonterminal state). */
const NONTERMINAL_STATUS = new Set(["queued", "in_progress", "pending", "running", "processing", "scheduled"]);
/** `status` words that say a generation failed, on any operation. */
const FAILED_STATUS = new Set(["failed", "cancelled", "canceled", "expired"]);
/** Responses API statuses that end a response normally (`incomplete`: output cut, prompt read). */
const RESPONSES_TERMINAL_STATUS = new Set(["completed", "incomplete"]);

/** Real prompt counters of the provider's usage object (a minimal compatible server's evidence). */
function hasPromptCounters(provider: ProviderKind, obj: JsonObj): boolean {
  const usage = asObj(obj.usage);
  const meta = asObj(obj.usageMetadata);
  const timings = asObj(obj.timings);
  const openai = usage !== null && (isCount(usage.prompt_tokens) || isCount(usage.input_tokens));
  const anthropic = usage !== null && isCount(usage.input_tokens);
  const gemini = meta !== null && isCount(meta.promptTokenCount);
  const llama = isCount(obj.tokens_evaluated) || (timings !== null && isCount(timings.prompt_n));
  if (provider === "anthropic") return anthropic;
  if (provider === "gemini") return gemini;
  if (provider === "local-openai") return openai || llama;
  return openai;
}

/**
 * One operation's reading of a buffered object: null when the object carries none of that
 * operation's generation fields (a usage-only reply at most), else what the container's own
 * terminal evidence says. Round 6 (M3): a container is recognised by the PRESENCE of its fields,
 * whatever their values; invalid values are then simply not terminal evidence. Round 7 (M3): an
 * object that names itself (`object: "response"`, `"chat.completion"`, `"text_completion"`,
 * `type: "message"`) is that operation's response whatever else it carries, so it never completes
 * on counters alone. `known`: the route or the body named this operation (a Responses `status`
 * member is then the response's own; otherwise only an `output` member shows one).
 */
type Classifier = (obj: JsonObj, known: boolean, requestedChoices: number | null) => GenerationStatus | null;

const responsesEvidence: Classifier = (obj, known) => {
  const container = "output" in obj || obj.object === "response" || ("status" in obj && known);
  if (!container) return null;
  const status = typeof obj.status === "string" ? obj.status.toLowerCase() : null;
  const outputOk = obj.output === undefined || Array.isArray(obj.output);
  return status !== null && RESPONSES_TERMINAL_STATUS.has(status) && outputOk ? "complete" : "unterminated";
};

/** R18: a terminal reason is a nonempty string, as the streaming accumulators require. */
const isReason = (v: unknown): boolean => typeof v === "string" && v.length > 0;

/**
 * Every choice finished, and the choices are exactly the expected ones: as many as the request
 * asked for (one when it asked for one, M3 round 9), or as many as were returned when that count
 * is unknown (round 7: never more, so a repeated index cannot hide among them), each index an
 * integer from 0 below that count, none repeated. A choice without an `index` member takes its
 * position; an explicit `index: null` is not a position.
 */
const choicesEvidence: Classifier = (obj, _known, requestedChoices) => {
  if (!("choices" in obj) && obj.object !== "chat.completion" && obj.object !== "text_completion") return null;
  const choices = Array.isArray(obj.choices) ? obj.choices.map(asObj) : null;
  if (choices === null || choices.length === 0) return "unterminated";
  if (!choices.every((c) => c !== null && isReason(c.finish_reason))) return "unterminated";
  const expected = requestedChoices ?? choices.length;
  if (choices.length !== expected) return "unterminated";
  const indexes = new Set<number>();
  for (let i = 0; i < choices.length; i++) {
    const choice = choices[i]!;
    const index = "index" in choice ? choice.index : i;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= expected) return "unterminated";
    indexes.add(index);
  }
  return indexes.size === expected ? "complete" : "unterminated";
};

/**
 * An Anthropic message: `type: "message"` (or no type beside a content list), its content (when
 * present) a list, and a string stop_reason (6A04: a stop_reason on another object is not one).
 */
const anthropicEvidence: Classifier = (obj) => {
  if (!("content" in obj) && !("stop_reason" in obj) && obj.type !== "message") return null;
  const contentOk = obj.content === undefined || Array.isArray(obj.content);
  const envelope = contentOk && (obj.type === "message" || (obj.type === undefined && Array.isArray(obj.content)));
  return envelope && isReason(obj.stop_reason) ? "complete" : "unterminated";
};

const geminiEvidence: Classifier = (obj) => {
  if (isReason(asObj(obj.promptFeedback)?.blockReason)) return "complete";
  if (!("candidates" in obj)) return null;
  const candidates = Array.isArray(obj.candidates) ? obj.candidates.map(asObj) : null;
  if (candidates === null || candidates.length === 0) return "unterminated";
  return candidates.every((c) => c !== null && isReason(c.finishReason)) ? "complete" : "unterminated";
};

const llamaEvidence: Classifier = (obj) => (typeof obj.stop === "boolean" ? (obj.stop ? "complete" : "unterminated") : null);

const CLASSIFIERS: Record<HealOperation, Classifier> = {
  "openai.responses": responsesEvidence,
  "openai.chat": choicesEvidence,
  "openai.completions": choicesEvidence,
  "anthropic.messages": anthropicEvidence,
  "gemini.generateContent": geminiEvidence,
  "llamacpp.completion": llamaEvidence,
};
/** The operations a provider's responses can belong to, most specific first (an unknown route reads only these). */
const PROVIDER_OPERATIONS: Record<ProviderKind, HealOperation[]> = {
  anthropic: ["anthropic.messages"],
  gemini: ["gemini.generateContent"],
  openai: ["openai.responses", "openai.chat"],
  "local-openai": ["openai.responses", "openai.chat", "llamacpp.completion"],
};

/**
 * 8A02 / R18: the operations a body may name for itself under each provider: its own, plus the
 * legacy Completions API on the OpenAI-shaped ones.
 */
const NAMEABLE_OPERATIONS: Record<ProviderKind, ReadonlySet<HealOperation>> = {
  anthropic: new Set(PROVIDER_OPERATIONS.anthropic),
  gemini: new Set(PROVIDER_OPERATIONS.gemini),
  openai: new Set([...PROVIDER_OPERATIONS.openai, "openai.completions"]),
  "local-openai": new Set([...PROVIDER_OPERATIONS["local-openai"], "openai.completions"]),
};

/**
 * 7A01: the operation a response names itself, by its own discriminator; null when it names none.
 * 8A02 / R18: only one of the provider's own counts, so another provider's discriminator (a
 * gateway's `object` beside an Anthropic message) never picks the classifier.
 */
function namedOperation(provider: ProviderKind, obj: JsonObj): HealOperation | null {
  const named: Array<HealOperation | null> = [
    obj.object === "response" ? "openai.responses" : null,
    obj.object === "chat.completion" ? "openai.chat" : null,
    obj.object === "text_completion" ? "openai.completions" : null,
    obj.type === "message" ? "anthropic.messages" : null,
  ];
  return named.find((op): op is HealOperation => op !== null && NAMEABLE_OPERATIONS[provider].has(op)) ?? null;
}

/** The member that holds each operation's generation container (llama.cpp's `stop` is a flag, so it has none). */
const CONTAINER_MEMBER: Partial<Record<HealOperation, string>> = {
  "openai.responses": "output",
  "openai.chat": "choices",
  "openai.completions": "choices",
  "anthropic.messages": "content",
  "gemini.generateContent": "candidates",
};

/**
 * 7A01 (round 9): the order an unnamed body on an unknown route is read in. The provider's own
 * operations, most specific first, except that an operation whose container member holds only a
 * string, number or boolean comes last: that is a gateway's metadata (`"output": "display text"`),
 * not a generation container, and must not hide the finished choices beside it. A member that is
 * null, an object or a list may be a broken container of its operation, so it keeps its place.
 */
function unnamedReadingOrder(provider: ProviderKind, obj: JsonObj): HealOperation[] {
  const scalarOnly = (op: HealOperation): boolean => {
    const key = CONTAINER_MEMBER[op];
    const v = key === undefined ? undefined : obj[key];
    return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
  };
  const ops = PROVIDER_OPERATIONS[provider];
  return [...ops.filter((op) => !scalarOnly(op)), ...ops.filter(scalarOnly)];
}

/**
 * M3 / C02: completion evidence for one buffered response object, provider-specific and positive.
 * 1. A known nonterminal `status` (queued, in_progress, ...) wins on any operation, and a failed or
 *    cancelled one is a provider error. Any other `status` word is the operation's business only:
 *    the Responses API's own `status` must be `completed` or `incomplete`; elsewhere it is
 *    unrelated metadata (a gateway's `"status": "ok"`) and neither completes nor invalidates.
 * 2. The recognized operation's container, when present, decides (see the classifiers): every
 *    chat choice has a string `finish_reason` (and exactly the requested `n` distinct choices);
 *    an Anthropic message has a string `stop_reason`; every Gemini candidate has a `finishReason`,
 *    or the prompt was blocked; llama.cpp says `stop: true`. Another provider's fields are not read.
 *    The operation is the route's. On an unknown route (7A01) it is the one the body names itself
 *    (`namedOperation`), read just as strictly; a body that names none is read as the first of the
 *    provider's own operations whose container it carries (a scalar in a container's place is
 *    metadata, read last: see `unnamedReadingOrder`).
 * 3. Only a usage-only reply (see `isUsageOnlyReply`) falls back to real prompt counters.
 */
function bufferedObjectStatus(provider: ProviderKind, operation: HealOperation | null, obj: JsonObj, requestedChoices: number | null): GenerationStatus {
  const status = typeof obj.status === "string" ? obj.status.toLowerCase() : null;
  if (status !== null && FAILED_STATUS.has(status)) return "provider_error";
  if (status !== null && NONTERMINAL_STATUS.has(status)) return "unterminated";
  const established = operation ?? namedOperation(provider, obj);
  const operations = established !== null ? [established] : unnamedReadingOrder(provider, obj);
  for (const op of operations) {
    const evidence = CLASSIFIERS[op](obj, established !== null, requestedChoices);
    if (evidence !== null) return evidence;
  }
  return operations.some((op) => isUsageOnlyReply(op, obj)) && hasPromptCounters(provider, obj) ? "complete" : "unterminated";
}

/**
 * 6A03 (round 7): the members a usage-only reply may have, per operation: who answered (`id`,
 * `model`, a creation time, a service tier) and the counters. Nothing that says what happened: no
 * `status`, no `object` or `type` (a body that names itself needs its operation's own evidence),
 * no job id, queue flag, message or result.
 */
const IDENTITY_MEMBERS = ["id", "model"];
const OPENAI_USAGE_ONLY = new Set([...IDENTITY_MEMBERS, "created", "system_fingerprint", "service_tier", "usage", "timings"]);
const USAGE_ONLY_MEMBERS: Record<HealOperation, ReadonlySet<string>> = {
  "openai.chat": OPENAI_USAGE_ONLY,
  "openai.completions": OPENAI_USAGE_ONLY,
  "openai.responses": new Set([...IDENTITY_MEMBERS, "created_at", "service_tier", "usage"]),
  "anthropic.messages": new Set([...IDENTITY_MEMBERS, "usage"]),
  "gemini.generateContent": new Set(["modelVersion", "responseId", "usageMetadata"]),
  "llamacpp.completion": new Set([...IDENTITY_MEMBERS, "usage", "timings", "tokens_evaluated", "tokens_predicted", "tokens_cached"]),
};

/**
 * The only bodies whose usage counters alone can show a finished generation: a minimal compatible
 * server's reply that carries nothing but the operation's usage-only members. An acknowledgement
 * envelope (`{"queued":true,"job_id":"j","usage":{...}}`, `"status":"accepted"`) is not one.
 */
function isUsageOnlyReply(operation: HealOperation, obj: JsonObj): boolean {
  const allowed = USAGE_ONLY_MEMBERS[operation];
  return Object.keys(obj).every((key) => allowed.has(key));
}

function generationStatusOf(outcome: StreamOutcome): GenerationStatus {
  if (outcome.providerError !== null) return "provider_error";
  return outcome.terminal ? "complete" : "unterminated";
}

/**
 * Parent-wait counters for tests; kvdiff itself never reads them and never resets the totals.
 * candidateChecks (B03): pending entries the waits have inspected. revealedIds (7T01): pending
 * recordings that revealed their response ID, each now in the response-ID index. waiting (7T01):
 * parent waits blocked at this moment, across every proxy of the process.
 */
export const parentWaitStats = { candidateChecks: 0, revealedIds: 0, waiting: 0 };

/** Largest backward clock step (ms) the arrival clock rides out instead of following. */
const ARRIVAL_BACKSTEP_LIMIT_MS = 1_000;

const DAY_MS = 86_400_000;
const utcDayOf = (ms: number): number => Math.floor(ms / DAY_MS);

/** One request's start: the ordering value kvdiff stores, and the raw clock sample it came from. */
export interface ArrivalStamp {
  /** Request start in arrival order (stored as `requestStartedMs`); see `createArrivalClock`. */
  startedAtMs: number;
  /** The raw clock sample, unadjusted: used for elapsed time (latency). */
  realMs: number;
}

/**
 * A05 / B05 / C04: request starts in arrival order that stay on the real clock's calendar day.
 * A request whose millisecond is new gets that millisecond exactly. One that arrives in the same
 * millisecond as the previous request, or after a small backward clock step (at most
 * ARRIVAL_BACKSTEP_LIMIT_MS between two RAW samples, so a step of exactly one second is ridden
 * out), gets the previous value plus the smallest step a double can still tell apart (2^-12 ms
 * near today's clock). An ordering value is never moved onto another UTC day than its raw sample:
 * past the 4,096th arrival in a day's last millisecond the value repeats (ordering then falls back
 * to the store's turn order), and a backward step across midnight follows the real clock. A
 * backward adjustment of more than ARRIVAL_BACKSTEP_LIMIT_MS is followed too. Each stamp keeps its
 * raw sample (`realMs`) for elapsed time, so latency never includes the ordering offset.
 */
export function createArrivalClock(now: () => number): () => ArrivalStamp {
  let last = Number.NEGATIVE_INFINITY;
  let lastRaw = Number.NEGATIVE_INFINITY;
  return () => {
    const t = now();
    const prevRaw = lastRaw;
    lastRaw = t;
    if (t > last || t < prevRaw - ARRIVAL_BACKSTEP_LIMIT_MS) {
      last = t;
      return { startedAtMs: t, realMs: t };
    }
    const ulp = 2 ** (Math.floor(Math.log2(Math.abs(last) || 1)) - 52);
    const next = last + Math.max(2 ** -12, ulp);
    if (utcDayOf(next) !== utcDayOf(t)) {
      // C04: stay on the real day: repeat the day's last value, or follow the clock back across midnight.
      if (utcDayOf(last) !== utcDayOf(t)) last = t;
      return { startedAtMs: last, realMs: t };
    }
    last = next;
    return { startedAtMs: next, realMs: t };
  };
}

function resolveDefaultUiDir(): string {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const candidateA = join(here, "ui");
  if (existsSync(candidateA)) return candidateA;
  return join(here, "..", "..", "dist", "ui");
}

function resolveUpstreamBase(provider: ProviderKind, opts: ProxyServerOptions): string {
  if (provider === "anthropic") return opts.upstreamAnthropic ?? "https://api.anthropic.com";
  if (provider === "gemini") return opts.upstreamGemini ?? "https://generativelanguage.googleapis.com";
  if (provider === "local-openai" && opts.upstreamLocal) return opts.upstreamLocal;
  return opts.upstreamOpenAi ?? "https://api.openai.com";
}

/** Prefix of the UI session cookies (`kvdiff_token_<port>`) of every kvdiff instance. */
const UI_COOKIE_PREFIX = "kvdiff_token_";

/**
 * The Cookie header without kvdiff's UI session cookies. Browsers do not separate cookies by port,
 * so a request can carry the cookie of this and other kvdiff instances; none of them is a provider
 * credential. Returns null when nothing else is left.
 */
function stripUiCookies(value: string | string[]): string | null {
  const raw = Array.isArray(value) ? value.join("; ") : value;
  const kept = raw
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !part.startsWith(UI_COOKIE_PREFIX));
  return kept.length > 0 ? kept.join("; ") : null;
}

/**
 * Headers forwarded to the provider. kvdiff's own credentials are removed explicitly: the UI
 * cookies and an `Authorization: Bearer` carrying this launch's UI token never leave the machine.
 * Provider credentials (x-api-key, x-goog-api-key, any other Authorization) pass through as sent.
 */
function buildForwardHeaders(
  incoming: http.IncomingHttpHeaders,
  upstreamUrl: URL,
  bodyRewritten: boolean,
  uiAccessToken: string
): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (lower === "x-kvdiff-session") continue;
    if (bodyRewritten && (lower === "content-encoding" || lower === "content-length")) continue;
    if (lower === "cookie") {
      const kept = stripUiCookies(v);
      if (kept !== null) headers[k] = kept;
      continue;
    }
    if (lower === "authorization") {
      const raw = (Array.isArray(v) ? v[0] : v).trim();
      const bearer = /^Bearer\s+(\S+)$/i.exec(raw);
      if (bearer && tokensMatch(bearer[1], uiAccessToken)) continue;
    }
    headers[k] = v;
  }
  headers["host"] = upstreamUrl.host;
  return headers;
}

function buildResponseHeaders(incoming: http.IncomingHttpHeaders): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (v === undefined) continue;
    if (HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
    headers[k] = v;
  }
  return headers;
}

/**
 * Non-generation traffic (files, batches, embeddings, model lists, anything unknown): stream the
 * request and response straight through with no buffering, size limit, inspection or recording.
 */
function forwardUnchanged(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  upstreamUrl: URL,
  uiAccessToken: string,
  connectLookup: LookupFunction | undefined
): void {
  const transport = upstreamUrl.protocol === "https:" ? https : http;
  const upstreamReq = transport.request(
    upstreamUrl,
    {
      method: req.method,
      headers: buildForwardHeaders(req.headers, upstreamUrl, false, uiAccessToken),
      ...(connectLookup ? { lookup: connectLookup } : {}),
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, buildResponseHeaders(upstreamRes.headers));
      upstreamRes.pipe(res);
      const cut = (err?: Error) => {
        if (!res.destroyed) res.destroy(err);
      };
      upstreamRes.on("error", cut);
      upstreamRes.on("aborted", () => cut());
      upstreamRes.on("close", () => {
        if (!upstreamRes.complete) cut();
      });
    }
  );
  res.on("close", () => {
    if (!res.writableFinished) upstreamReq.destroy();
  });
  req.on("error", () => upstreamReq.destroy());
  upstreamReq.on("error", (err) => {
    if (!res.headersSent) {
      const refused = upstreamErrorBody(err);
      res.writeHead(refused.status, { "content-type": "application/json" });
      if (!res.writableEnded) {
        res.end(JSON.stringify(refused.body));
      }
    } else if (!res.destroyed) {
      res.destroy(err);
    }
  });
  req.pipe(upstreamReq);
}

/** Code on a connection refused by the guarded lookup because the name now reaches this listener. */
const SELF_TARGET_CONNECT_CODE = "KVDIFF_SELF_TARGET";

/** Response for an upstream request error: 508 for a refused self-target connect, else 502. */
function upstreamErrorBody(err: Error): { status: number; body: { error: string; message: string } } {
  if ((err as NodeJS.ErrnoException).code === SELF_TARGET_CONNECT_CODE) {
    return { status: 508, body: { error: "kvdiff_self_target", message: err.message } };
  }
  return { status: 502, body: { error: "kvdiff_upstream_error", message: err.message } };
}

/** Provider label of the upstream a request goes to (matches the --upstream-<label> flags). */
function upstreamLabelFor(provider: ProviderKind, opts: ProxyServerOptions): string {
  if (provider === "local-openai" && opts.upstreamLocal) return "local";
  return provider === "anthropic" || provider === "gemini" ? provider : "openai";
}

/**
 * Result of waiting for pending turn recordings: drained, or how many were still in progress,
 * plus cumulative counts (since the proxy started) of generations that did not become turns:
 * `failed` recordings (storing the turn threw, e.g. SQLite full or locked) and `unreadable`
 * successful (2xx) responses whose body or stream kvdiff could not decode or parse. A caller
 * judging results (CI gates) must not treat a run with either as fully recorded.
 */
export interface DrainResult {
  drained: boolean;
  pending: number;
  failed: number;
  unreadable: number;
}

/**
 * A07: what a drain covers. With `sessionId`, only that session's pending recordings are awaited
 * and only its failed / unreadable counts are reported, the same scope as that session's summary.
 * Without it: every session on this listener.
 */
export interface DrainScope {
  sessionId?: string;
}

export async function createProxyServer(opts: ProxyServerOptions): Promise<{
  server: http.Server;
  /** Where the listener is bound: `http://<host>:<port>`. A wildcard host is not a connectable address. */
  url: string;
  /**
   * The address a client on this machine connects to (N21): `url`, or the loopback address of the
   * same listener when the host is a wildcard (`0.0.0.0` -> `127.0.0.1`, `::` -> `[::1]`).
   */
  clientUrl: string;
  /** Link that opens the UI and signs the browser in: `<clientUrl>/?token=<accessToken>`. */
  uiUrl: string;
  /** Per-launch session API token (cookie or `Authorization: Bearer`). */
  accessToken: string;
  port: number;
  /**
   * Wait until every in-flight turn recording is stored, at most `timeoutMs` (default 5 s).
   * Call before reading results (summaries, CI gates) or closing the store.
   */
  drainRecordings: (timeoutMs?: number, scope?: DrainScope) => Promise<DrainResult>;
  /** Drains pending recordings (bounded), then stops the listener. */
  close: (opts?: { drainTimeoutMs?: number }) => Promise<void>;
}> {
  // Neon V03: a blank local upstream used to count as none, sending local traffic to OpenAI.
  for (const [source, url] of [
    ["upstreamAnthropic", opts.upstreamAnthropic],
    ["upstreamOpenAi", opts.upstreamOpenAi],
    ["upstreamGemini", opts.upstreamGemini],
    ["upstreamLocal", opts.upstreamLocal],
  ] as const) {
    if (url !== undefined) validateUpstreamUrl(source, url);
  }
  const host = opts.host ?? "127.0.0.1";
  const accessToken = opts.accessToken ?? generateAccessToken();
  const allowedHostnames = buildAllowedHostnames(host);
  // Set once the listener is bound; requests cannot arrive before that.
  let listenerPort = 0;
  let listenerHosts: string[] = [host];
  /**
   * M1: upstreams on the listener port whose host name did not resolve at startup. Each is
   * resolved again before its first request; until that succeeds and shows no loop, requests to it
   * are refused with a clear error instead of being forwarded unverified.
   */
  const unverifiedUpstreams = new Map<
    string,
    {
      label: string;
      url: string;
      check: Promise<{ status: number; code: string; message: string } | null> | null;
      /** A15: when a self-target refusal was decided; it is kept for SELF_TARGET_RECHECK_MS. */
      refusedAt?: number;
    }
  >();
  const verifyUpstreamBeforeUse = async (
    upstreamBase: string
  ): Promise<{ status: number; code: string; message: string } | null> => {
    const entry = unverifiedUpstreams.get(upstreamBase);
    if (!entry) return null;
    // A15: a refusal is retained for a bounded interval, then the name is checked again, so a
    // DNS fix (or a moved listener) is picked up without restarting kvdiff.
    if (entry.refusedAt !== undefined && Date.now() - entry.refusedAt >= SELF_TARGET_RECHECK_MS) {
      entry.check = null;
      entry.refusedAt = undefined;
    }
    entry.check ??= (async () => {
      const unresolved: Array<{ label: string; url: string }> = [];
      const loop = await findSelfTargetUpstream([entry], listenerHosts, listenerPort, opts.selfTargetProbe ?? {}, unresolved);
      if (loop) {
        entry.refusedAt = Date.now();
        return {
          status: 508,
          code: "kvdiff_self_target",
          message:
            `${selfTargetError(loop, listenerHosts[0], listenerPort).message} ` +
            `kvdiff checks the name again ${SELF_TARGET_RECHECK_MS / 1000} s after this refusal.`,
        };
      }
      if (unresolved.length > 0) {
        entry.check = null; // retry on the next request
        return {
          status: 502,
          code: "kvdiff_upstream_unverified",
          message:
            `kvdiff could not resolve ${describeUpstreamForLog(entry.label, entry.url)} to confirm it does not lead back ` +
            `to this listener (port ${listenerPort}), so the request was not forwarded. Check DNS, or point ` +
            `--upstream-${entry.label} at the provider by IP address or on another port.`,
        };
      }
      unverifiedUpstreams.delete(upstreamBase);
      return null;
    })();
    return entry.check;
  };
  /**
   * M1: the address the request connects to is checked, not only the one the startup or
   * first-use check saw. For an upstream host name on the listener port, the transport resolves it
   * through this lookup at connect time; if any resolved address reaches this listener the
   * connection is refused (508 kvdiff_self_target), so a DNS answer that changes after the check
   * cannot loop requests back here. Other upstreams use the default resolver unchanged.
   */
  const connectLookupFor = (upstreamUrl: URL, label: string): LookupFunction | undefined => {
    const targetPort = upstreamUrl.port ? Number(upstreamUrl.port) : upstreamUrl.protocol === "https:" ? 443 : 80;
    const hostname = normalizeHostLiteral(upstreamUrl.hostname);
    if (listenerPort <= 0 || targetPort !== listenerPort || !hostname || isIP(hostname) !== 0 || hostname === "localhost") {
      return undefined;
    }
    const probe = opts.selfTargetProbe ?? {};
    const resolveNames = probe.lookup ?? defaultLookup;
    const lookupFn = (name: string, options: { family?: number | string; all?: boolean }, callback: (...args: unknown[]) => void) => {
      void (async () => {
        const addresses = (await resolveNames(name)) ?? [];
        for (const address of addresses) {
          const literal = isIP(address) === 6 ? `[${address}]` : address;
          const loop = await findSelfTargetUpstream([{ label, url: `http://${literal}:${listenerPort}` }], listenerHosts, listenerPort, probe);
          if (loop) {
            const err = new Error(
              `${selfTargetError({ label, url: upstreamUrl.href }, listenerHosts[0], listenerPort).message} ` +
                `(the name resolved to this listener when kvdiff connected).`
            ) as NodeJS.ErrnoException;
            err.code = SELF_TARGET_CONNECT_CODE;
            callback(err);
            return;
          }
        }
        const want = options.family === 4 || options.family === "IPv4" ? 4 : options.family === 6 || options.family === "IPv6" ? 6 : 0;
        const usable = addresses
          .map((address) => ({ address, family: isIP(address) }))
          .filter((a) => a.family !== 0 && (want === 0 || a.family === want));
        if (usable.length === 0) {
          const err = new Error(`getaddrinfo ENOTFOUND ${name}`) as NodeJS.ErrnoException;
          err.code = "ENOTFOUND";
          callback(err);
          return;
        }
        if (options.all) callback(null, usable);
        else callback(null, usable[0].address, usable[0].family);
      })().catch((err: unknown) => callback(err instanceof Error ? err : new Error(String(err))));
    };
    return lookupFn as unknown as LookupFunction;
  };
  const maxRequestBytes = opts.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  const resolvedUiDir = resolve(opts.uiDir ?? resolveDefaultUiDir());
  const uiDirPrefix = resolvedUiDir.endsWith(sep) ? resolvedUiDir : `${resolvedUiDir}${sep}`;
  const sseClients = new Set<http.ServerResponse>();
  // Generation requests whose turn is not stored yet. A client can see the end of its response
  // before kvdiff has decoded, parsed and stored it, so results are read only after a drain.
  const pendingRecordings = new Set<Promise<void>>();
  // The same pending recordings by session (with their arrival order) and by provider response ID
  // once a stream reveals it, so a continuation can wait for its own parent and nothing else.
  // M6: each entry keeps its provider, its recognized operation and its revealed response ID, so a
  // recording that cannot produce a continuation's parent (another provider, another operation, or
  // a different ID already revealed) is never awaited.
  interface PendingEntry {
    seq: number;
    provider: ProviderKind;
    operation: HealOperation | null;
    responseId: string | null;
    settled: boolean;
    done: Promise<void>;
  }
  const pendingBySession = new Map<string, Set<PendingEntry>>();
  // M6: keyed by session, provider AND response ID, and every registration is kept: two contexts
  // that produce the same ID (compatible providers do not promise global uniqueness) never replace
  // each other, and a continuation only considers entries that arrived before it.
  const pendingByResponseId = new Map<string, Set<PendingEntry>>();
  const responseKey = (sessionId: string, provider: ProviderKind, id: string) => `${sessionId}\u0000${provider}\u0000${id}`;
  // B03: continuations waiting on a session's pending recordings. Each registers ONE listener for
  // its whole wait and is told about every identity change and settlement in that session.
  const parentWaiters = new Map<string, Set<(changed: PendingEntry) => void>>();
  const notifyParentWaiters = (sessionId: string, changed: PendingEntry): void => {
    for (const waiter of parentWaiters.get(sessionId) ?? []) waiter(changed);
  };
  let pendingSeq = 0;
  const trackPendingRecording = (
    sessionId: string,
    provider: ProviderKind,
    operation: HealOperation | null
  ): { seq: number; settle: () => void; registerResponseId: (id: string | null) => void } => {
    let finish!: () => void;
    const pending = new Promise<void>((r) => (finish = r));
    pendingRecordings.add(pending);
    const entry: PendingEntry = { seq: ++pendingSeq, provider, operation, responseId: null, settled: false, done: pending };
    const sessionSet = pendingBySession.get(sessionId) ?? new Set<PendingEntry>();
    sessionSet.add(entry);
    pendingBySession.set(sessionId, sessionSet);
    let key: string | null = null;
    let settled = false;
    return {
      seq: entry.seq,
      registerResponseId: (id) => {
        if (settled || key !== null || !id) return;
        key = responseKey(sessionId, provider, id);
        entry.responseId = id;
        const set = pendingByResponseId.get(key) ?? new Set<PendingEntry>();
        set.add(entry);
        pendingByResponseId.set(key, set);
        parentWaitStats.revealedIds++;
        notifyParentWaiters(sessionId, entry);
      },
      settle: () => {
        if (settled) return;
        settled = true;
        entry.settled = true;
        pendingRecordings.delete(pending);
        sessionSet.delete(entry);
        if (sessionSet.size === 0) pendingBySession.delete(sessionId);
        if (key !== null) {
          const set = pendingByResponseId.get(key);
          set?.delete(entry);
          if (set && set.size === 0) pendingByResponseId.delete(key);
        }
        finish();
        notifyParentWaiters(sessionId, entry);
      },
    };
  };

  /**
   * Wait (bounded) until the parent of a Responses API continuation is recorded. Candidates are
   * the earlier pending Responses recordings of the same session and provider that revealed that
   * response ID; when none has (a buffered response's ID is read only after it ends), the earlier
   * ones whose ID is still unknown. M6: another provider's recording, another operation's (a Chat
   * Completions call never produces a Responses parent) or one that already revealed a different
   * ID can never be the parent. Later requests are never awaited, so two continuations cannot
   * wait on each other.
   * A08: the stored parent is checked again every time a candidate settles or reveals its ID, so
   * the wait ends as soon as the parent is available or nothing can still produce it.
   * B03: the candidate set is built ONCE per wait and then updated in place from each change
   * notification (a reveal moves or drops one entry, a settlement drops it), with one listener and
   * one timer per waiting continuation: linear in the number of candidates, however they settle.
   * 6A06: a parent that already revealed its ID is found through the response-ID index, and the
   * unidentified recordings are collected only if every named candidate settles without it.
   * Returns false when the wait timed out with the parent still unavailable.
   */
  const waitForParentRecording = async (
    sessionId: string,
    provider: ProviderKind,
    previousResponseId: string | null | undefined,
    selfSeq: number,
    timeoutMs: number
  ): Promise<boolean> => {
    if (!previousResponseId) return true;
    const parentStored = () =>
      opts.store.findBaselineTurn(sessionId, provider, {
        explicitKey: null,
        firstUserHash: null,
        systemHash: null,
        messageCount: 1,
        previousResponseId,
      }) !== null;
    if (parentStored()) return true;
    const eligible = (e: PendingEntry) => e.seq < selfSeq && e.provider === provider && e.operation === "openai.responses";
    // 6A06: the response-ID index first. A pending recording that already revealed the parent's ID
    // is the only candidate while it is pending; the unidentified ones are collected only when no
    // such recording is (left) pending, so concurrent continuations of a known parent never hold
    // each other as candidates.
    const named = new Set<PendingEntry>();
    for (const e of pendingByResponseId.get(responseKey(sessionId, provider, previousResponseId)) ?? []) {
      parentWaitStats.candidateChecks++;
      if (eligible(e)) named.add(e);
    }
    let unnamed: Set<PendingEntry> | null = null;
    const collectUnnamed = (): Set<PendingEntry> => {
      const set = new Set<PendingEntry>();
      for (const e of pendingBySession.get(sessionId) ?? []) {
        parentWaitStats.candidateChecks++;
        if (eligible(e) && !e.settled && e.responseId === null) set.add(e);
      }
      return set;
    };
    if (named.size === 0) unnamed = collectUnnamed();
    const remaining = () => (named.size > 0 ? named.size : (unnamed?.size ?? 0));
    // Nothing earlier can still produce the parent: it is unknown here, not late.
    if (remaining() === 0) return true;

    let wake: (() => void) | null = null;
    const listener = (changed: PendingEntry) => {
      const revealsParent = !changed.settled && changed.responseId === previousResponseId && eligible(changed);
      if (!named.has(changed) && !unnamed?.has(changed) && !revealsParent) return;
      parentWaitStats.candidateChecks++;
      if (changed.settled) {
        named.delete(changed);
        unnamed?.delete(changed);
      } else if (revealsParent) {
        unnamed?.delete(changed);
        named.add(changed);
      } else if (changed.responseId !== null) {
        unnamed?.delete(changed);
      }
      wake?.();
    };
    const waiters = parentWaiters.get(sessionId) ?? new Set<(changed: PendingEntry) => void>();
    waiters.add(listener);
    parentWaiters.set(sessionId, waiters);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      wake?.();
    }, Math.max(0, timeoutMs));
    parentWaitStats.waiting++;
    try {
      for (;;) {
        await new Promise<void>((r) => (wake = r));
        wake = null;
        if (parentStored()) return true;
        if (timedOut) return false;
        // Every named candidate settled without storing the parent: only now can an unidentified
        // earlier recording be it.
        if (named.size === 0 && unnamed === null) unnamed = collectUnnamed();
        if (remaining() === 0) return true;
      }
    } finally {
      parentWaitStats.waiting--;
      clearTimeout(timer);
      waiters.delete(listener);
      if (waiters.size === 0) parentWaiters.delete(sessionId);
    }
  };
  // A05 / B05: see createArrivalClock.
  const nextStartedAt = createArrivalClock(() => Date.now());
  // Failed recordings and unreadable responses, in total and per session (A07).
  const outcomeCounts = { failed: 0, unreadable: 0 };
  const outcomeBySession = new Map<string, { failed: number; unreadable: number }>();
  const countOutcome = (sessionId: string, kind: "failed" | "unreadable"): void => {
    outcomeCounts[kind]++;
    const c = outcomeBySession.get(sessionId) ?? { failed: 0, unreadable: 0 };
    c[kind]++;
    outcomeBySession.set(sessionId, c);
  };
  const drainRecordings = async (timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS, scope: DrainScope = {}): Promise<DrainResult> => {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const sid = scope.sessionId;
    const counts = () => (sid === undefined ? { ...outcomeCounts } : { ...(outcomeBySession.get(sid) ?? { failed: 0, unreadable: 0 }) });
    const pendingNow = (): Array<Promise<void>> =>
      sid === undefined ? [...pendingRecordings] : [...(pendingBySession.get(sid) ?? [])].map((e) => e.done);
    for (let waiting = pendingNow(); waiting.length > 0; waiting = pendingNow()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { drained: false, pending: waiting.length, ...counts() };
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.all(waiting), new Promise<void>((r) => (timer = setTimeout(r, remaining)))]);
      clearTimeout(timer);
    }
    return { drained: true, pending: 0, ...counts() };
  };
  // In-memory rolling cache of the most recent raw body per turnId when --no-store-body is enabled
  const ephemeralBodies = new Map<number, string>();
  const MAX_EPHEMERAL_BODIES = 32;
  // First turn this proxy kept in memory: an older privacy-mode turn was recorded by an earlier run.
  let firstEphemeralTurnId: number | null = null;

  const broadcastEvent = (payload: unknown): void => {
    const msg = `data: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      client.write(msg);
    }
  };

  const serveUiAsset = (reqPath: string, res: http.ServerResponse): void => {
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(reqPath);
    } catch {
      res.writeHead(400);
      res.end("Bad Request");
      return;
    }

    const stripped = decodedPath.replace(/^\/__kvdiff\/?/, "/");
    const rel = stripped === "/" || stripped === "" ? "index.html" : stripped.replace(/^\/+/, "");
    const safePath = resolve(resolvedUiDir, rel);

    if (safePath !== resolvedUiDir && !safePath.startsWith(uiDirPrefix)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    const target = existsSync(safePath) && statSync(safePath).isFile()
      ? safePath
      : join(resolvedUiDir, "index.html");

    if (!existsSync(target)) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><body style="font-family:monospace;background:#0d1117;color:#c9d1d9;padding:24px"><h2>kvdiff proxy running</h2><p>UI bundle not built yet. Run <code>npm run build</code>.</p></body></html>`
      );
      return;
    }

    const ext = extname(target).toLowerCase();
    res.writeHead(200, { "content-type": MIME_TYPES[ext] ?? "application/octet-stream" });
    res.end(readFileSync(target));
  };

  const server = http.createServer(async (req, res) => {
    res.on("error", () => {
      // swallow client socket reset errors safely
    });
    // Set for generation requests: marks this request's recording as finished (idempotent).
    let settleRecording: () => void = () => {};
    let registerResponseId: (id: string | null) => void = () => {};
    let recordingSeq = 0;
    if (listenerPort === 0) {
      // Bound but the self-target check has not finished: forwarding now could loop.
      res.writeHead(503, { "content-type": "application/json; charset=utf-8", "retry-after": "1" });
      res.end(JSON.stringify({ error: "kvdiff_starting" }));
      return;
    }

    try {
      const { pathname, search, normalized } = normalizeIncomingUrl(req.url ?? "/");

      const isInternalRoute =
        pathname.startsWith("/__kvdiff") ||
        (req.method === "GET" && (pathname === "/" || pathname.startsWith("/assets/")));

      if (isInternalRoute && !isAllowedInternalRequest(req, allowedHostnames, listenerPort)) {
        res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "forbidden_host" }));
        return;
      }

      if (pathname.startsWith("/__kvdiff") && req.method !== "GET") {
        res.writeHead(405, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "method_not_allowed" }));
        return;
      }

      const isApiRoute = pathname === SESSION_API_PATH || pathname.startsWith(`${SESSION_API_PATH}/`);
      if (isApiRoute && !isAuthorizedRequest(req, accessToken, listenerPort)) {
        res.writeHead(401, {
          "content-type": "application/json; charset=utf-8",
          "www-authenticate": 'Bearer realm="kvdiff"',
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ error: { code: "unauthorized", message: UNAUTHORIZED_MESSAGE } }));
        return;
      }

      // The startup link carries the token once: trade it for an HttpOnly cookie and drop it from
      // the address bar (and from history and Referer headers) with a redirect.
      if (isInternalRoute && !isApiRoute && req.method === "GET" && search) {
        const offered = new URLSearchParams(search).get(TOKEN_QUERY_PARAM);
        if (offered !== null) {
          const headers: Record<string, string> = {
            location: pathname,
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
          };
          if (tokensMatch(offered, accessToken)) {
            headers["set-cookie"] = buildAccessCookie(listenerPort, accessToken);
          }
          res.writeHead(302, headers);
          res.end();
          return;
        }
      }

      // Internal kvdiff API & UI routes
      if (pathname === "/__kvdiff/api/sessions" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(opts.store.listSessions()));
        return;
      }

      const turnsMatch = /^\/__kvdiff\/api\/sessions\/([^/]+)\/turns$/.exec(pathname);
      if (turnsMatch && req.method === "GET") {
        let sessionId: string;
        try {
          sessionId = decodeURIComponent(turnsMatch[1]);
        } catch {
          res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "invalid_session_id" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(opts.store.getSessionTurnSummaries(sessionId)));
        return;
      }

      if (pathname === "/__kvdiff/api/events" && req.method === "GET") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(`data: ${JSON.stringify({ type: "connected" })}\n\n`);
        sseClients.add(res);
        const dropClient = () => sseClients.delete(res);
        req.on("close", dropClient);
        res.on("close", dropClient);
        res.on("error", dropClient);
        return;
      }

      if (
        req.method === "GET" &&
        (pathname === "/" || pathname.startsWith("/__kvdiff") || pathname.startsWith("/assets/"))
      ) {
        serveUiAsset(pathname, res);
        return;
      }

      // Reverse proxy LLM API traffic
      const arrival = nextStartedAt();
      const startedAt = arrival.startedAtMs;
      const provider = requestProvider(req.method, pathname, req.headers, opts);
      const upstreamBase = resolveUpstreamBase(provider, opts);
      // Everything except a provider's generation routes streams through unbuffered and unrecorded.
      const isGeneration = req.method === "POST" && isGenerationEndpoint(provider, pathname, opts.routePrefix);
      const sessionHeader = req.headers["x-kvdiff-session"];
      const sessionId =
        (typeof sessionHeader === "string" && sessionHeader.trim()) || opts.defaultSessionId;
      if (isGeneration) {
        // A06: a pending recording from the moment the request is identified, before any await
        // (upstream verification included), so a drain can never miss it. Settled on every path.
        const pending = trackPendingRecording(sessionId, provider, healOperationForRoute(provider, generationPath(pathname, opts.routePrefix)));
        settleRecording = pending.settle;
        registerResponseId = pending.registerResponseId;
        recordingSeq = pending.seq;
      }
      const refusal = await verifyUpstreamBeforeUse(upstreamBase);
      // R02: the check is an await. A client that left meanwhile has nothing left to forward or
      // record, and reading its body would wait for an end that never comes.
      if (req.destroyed || res.destroyed) {
        settleRecording();
        return;
      }
      if (refusal) {
        settleRecording();
        res.writeHead(refusal.status, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: refusal.code, message: refusal.message }));
        return;
      }
      const upstreamUrl = buildUpstreamUrl(
        upstreamBase,
        pathname,
        search,
        provider === "openai" && Boolean(opts.upstreamOpenAiIsClientBase)
      );

      const connectLookup = connectLookupFor(upstreamUrl, upstreamLabelFor(provider, opts));
      if (!isGeneration) {
        forwardUnchanged(req, res, upstreamUrl, accessToken, connectLookup);
        return;
      }

      const { buf: rawReqBuf, truncated: reqTruncated } = await readStreamToBuffer(req, maxRequestBytes);
      if (reqTruncated) {
        res.writeHead(413, { "content-type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            error: "kvdiff_payload_too_large",
            message: `Request body exceeded kvdiff buffer limit (${maxRequestBytes} bytes).`,
          })
        );
        settleRecording();
        return;
      }
      const reqDecoded = decodeBody(rawReqBuf, req.headers["content-encoding"], maxRequestBytes);
      // An undecodable body is never read as prompt text: forward it unchanged and skip inspection.
      const inspectable = reqDecoded.status === "identity" || reqDecoded.status === "decoded";
      const inspectReqBuf = inspectable ? reqDecoded.body : Buffer.alloc(0);
      if (!inspectable) {
        logSkippedInspection(`${req.method} ${pathname}`, `request_${reqDecoded.reason}`, describeDecodeFailure(reqDecoded));
      }

      let forwardReqBuf = rawReqBuf;
      let healed = false;
      let healChanges: string[] = [];
      let recordedReqBuf = inspectReqBuf;
      // A prompt_cache_key kvdiff injected routes the cache; it never identifies the conversation.
      let injectedCacheKey: string | null = null;

      const anyHealEnabled = Boolean(opts.heal || opts.healCacheKey || opts.healTimestamps);
      // Mutations apply only to supported generation calls; all other traffic is forwarded byte-for-byte
      if (anyHealEnabled && inspectReqBuf.length > 0) {
        // N22: healing looks at the request before it is forwarded. If that look fails (a valid
        // body nested deeper than a walker follows, a store error), the request is not kvdiff's to
        // refuse: it is forwarded exactly as sent, and the turn says healing was skipped.
        try {
          let baselineBody: string | undefined;
          const operation = healOperationForRoute(provider, generationPath(pathname, opts.routePrefix));
          // T11: a failed baseline lookup (SQLITE_BUSY, an I/O error) costs the request its clock pin
          // only: tool sorting and the cache key below still apply.
          if (opts.healTimestamps) {
            try {
              const preFp = extractConversationFingerprint(provider, inspectReqBuf);
              // A continuation pins against its parent's body, which may still be being recorded.
              const parentReady = await waitForParentRecording(sessionId, provider, preFp.previousResponseId, recordingSeq, PARENT_HEAL_WAIT_MS);
              // 6A01: pin only against the store's ordinary baseline, and only when no compaction
              // comparison is possible. A compaction comparison is provisional (the recording may still
              // reject it and compare with another turn), so it never supplies the live clock: such a
              // request is forwarded as sent.
              const selection = opts.store.selectBaseline(sessionId, provider, preFp, { startedAtMs: startedAt });
              const candidate = selection.compactionCandidate ? null : selection.turn;
              // N03: the clock comes only from this request's own past: a proven ancestor (not an
              // inferred "edited" or "unproven" comparison, which a concurrent branch sharing the
              // opener also gets), recorded on the same operation, so the baseline's system text is
              // read from the fields that operation defines. Anything else forwards the clock as sent.
              const baselineTurn =
                candidate !== null &&
                candidate.baselineRelation === "ancestor" &&
                operation !== null &&
                healOperationForRoute(provider, generationPath(candidate.endpoint, opts.routePrefix)) === operation &&
                // T09: another model shares no cache with the baseline (Gemini names it in the URL).
                candidate.model === extractModelFromRequest(provider, normalized, safeParseJsonObject(inspectReqBuf))
                  ? candidate
                  : null;
              // A08: the message follows the baseline actually selected, not the wait alone.
              if (!parentReady && !baselineTurn) {
                logParentWait(pathname, PARENT_HEAL_WAIT_MS, "timestamps are not pinned for this request");
              }
              if (baselineTurn) {
                baselineBody = baselineTurn.rawRequestBody || ephemeralBodies.get(baselineTurn.id);
              }
            } catch (lookupErr) {
              baselineBody = undefined;
              // The error's kind only: its message can quote the request.
              logPinSkipped(`${req.method} ${pathname}`, lookupErr instanceof Error ? lookupErr.name : "error");
            }
          }
          const cacheKey = opts.healCacheKey && acceptsPromptCacheKey(provider, pathname) ? `kvdiff-${sessionId}` : undefined;
          const healRes: { body: Buffer; changes: string[]; skipped?: string } =
            operation === null
              ? { body: inspectReqBuf, changes: [], skipped: "this route has no supported healing" }
              : healRequestPayload(provider, inspectReqBuf, {
                  operation,
                  // Explicit: the helper's own default sorts tools, which only --heal may enable.
                  sortTools: Boolean(opts.heal),
                  cacheKey,
                  healTimestamps: Boolean(opts.healTimestamps),
                  baselineBody,
                });
          if (healRes.changes.length > 0) {
            forwardReqBuf = healRes.body;
            recordedReqBuf = healRes.body;
            healed = true;
            healChanges = healRes.changes;
            if (cacheKey && healRes.changes.some((c) => c.startsWith("injected stable prompt_cache_key"))) {
              injectedCacheKey = cacheKey;
            }
          } else if (healRes.skipped) {
            // H8: forwarded byte-for-byte; the turn says why (fixed schema words and indexes only).
            healChanges = [`${HEAL_SKIPPED_PREFIX}${healRes.skipped}`];
          }
        } catch (healErr) {
          forwardReqBuf = rawReqBuf;
          recordedReqBuf = inspectReqBuf;
          healed = false;
          injectedCacheKey = null;
          healChanges = [`${HEAL_SKIPPED_PREFIX}the request could not be inspected`];
          // The error's kind only: its message can quote the request.
          logSkippedInspection(`${req.method} ${pathname}`, "heal_inspection_failed", healErr instanceof Error ? healErr.name : "error");
        }
      }

      const forwardHeaders = buildForwardHeaders(req.headers, upstreamUrl, healed, accessToken);
      if (healed) {
        forwardHeaders["content-length"] = String(forwardReqBuf.length);
      }

      // S06 (round 3): reading the body and the --heal-timestamps parent wait are awaits too. A
      // client that left meanwhile is not forwarded (the close listener below would never fire
      // for it, so nothing would cancel the upstream request). Only the response is checked: the
      // request has been read to its end, which destroys it.
      if (res.destroyed || res.closed) {
        settleRecording();
        return;
      }
      const transport = upstreamUrl.protocol === "https:" ? https : http;
      let gotResponse = false;
      // S06: set when the upstream response has ended; a client that leaves before then cuts it.
      let upstreamEnded = false;
      let clientLeftEarly = false;
      // Neon V01: the response, once it arrives, so a client that leaves can cut it directly.
      let upstreamResponse: http.IncomingMessage | null = null;
      const upstreamReq = transport.request(
        upstreamUrl,
        {
          method: req.method,
          headers: forwardHeaders,
          ...(connectLookup ? { lookup: connectLookup } : {}),
        },
        (upstreamRes) => {
          gotResponse = true;
          upstreamResponse = upstreamRes;
          const statusCode = upstreamRes.statusCode ?? 502;
          res.writeHead(statusCode, buildResponseHeaders(upstreamRes.headers));

          const contentType = String(upstreamRes.headers["content-type"] ?? "").toLowerCase();
          const isSse = contentType.includes("text/event-stream");
          const sseParser = isSse ? new StreamingUsageSseParser(provider) : null;
          // Parsed once, here or when the turn is recorded.
          let reqObjMemo: Record<string, unknown> | null | undefined;
          const requestObject = (): Record<string, unknown> | null =>
            reqObjMemo === undefined ? (reqObjMemo = safeParseJsonObject(recordedReqBuf)) : reqObjMemo;
          const route = generationPath(pathname, opts.routePrefix);
          if (sseParser && hasChoiceStream(provider, route)) {
            const choices = requestedChoiceCount(provider, route, requestObject());
            if (choices !== null) sseParser.expectChoices(choices);
          }
          const sseDecoder = isSse ? createStreamingDecompressor(upstreamRes.headers["content-encoding"]) : null;
          const sseDecompressor = sseDecoder === "unsupported" ? null : sseDecoder;
          // Set when a compressed SSE response cannot be decoded; its bytes are never parsed.
          let sseDecodeFailure: "encoding_unsupported" | "decode_corrupt" | "decoded_too_large" | null =
            sseDecoder === "unsupported" ? "encoding_unsupported" : null;
          let sseDecompressDone: Promise<void> | null = null;

          if (sseParser && sseDecompressor) {
            sseDecompressDone = new Promise<void>((resolveDone) => {
              // R03: the decoded size is counted here; past the buffer limit the decoder stops
              // and the stream is not parsed, so a small compressed body cannot expand without
              // bound in memory.
              let decodedBytes = 0;
              sseDecompressor.on("data", (decChunk: Buffer) => {
                if (sseDecodeFailure) return;
                decodedBytes += decChunk.length;
                if (decodedBytes > maxRequestBytes) {
                  sseDecodeFailure = "decoded_too_large";
                  sseDecompressor.destroy();
                  resolveDone();
                  return;
                }
                sseParser.push(decChunk);
                registerResponseId(sseParser.responseId);
              });
              sseDecompressor.on("end", () => resolveDone());
              sseDecompressor.on("close", () => resolveDone());
              sseDecompressor.on("error", () => {
                sseDecodeFailure ??= "decode_corrupt";
                resolveDone();
              });
            });
          }

          const respChunks: Buffer[] = [];
          const maxBufferedBytes = 8 * 1024 * 1024;
          let respBytes = 0;
          let upstreamErrored = false;

          upstreamRes.on("data", (chunk: Buffer) => {
            if (!res.writableEnded && !res.destroyed) {
              const ok = res.write(chunk);
              if (!ok) {
                upstreamRes.pause();
                res.once("drain", () => {
                  if (!upstreamRes.destroyed) upstreamRes.resume();
                });
              }
            }
            if (sseParser) {
              if (sseDecompressor) {
                if (!sseDecodeFailure) sseDecompressor.write(chunk);
              } else if (!sseDecodeFailure) {
                sseParser.push(chunk);
                registerResponseId(sseParser.responseId);
              }
            } else if (respBytes < maxBufferedBytes) {
              respChunks.push(chunk);
              respBytes += chunk.length;
            }
          });

          upstreamRes.on("end", async () => {
            upstreamEnded = true;
            if (!res.writableEnded && !res.destroyed) res.end();
            try {
              if (sseDecompressor) {
                if (!sseDecompressor.destroyed) sseDecompressor.end();
                await sseDecompressDone;
              }

              // Skip truncated/errored upstream streams so broken responses never pollute baselines.
              // S06: so is a response whose client left before it ended: destroying a paused
              // response can drop chunks Node had already buffered and still end it as complete.
              if (upstreamErrored || clientLeftEarly || !upstreamRes.complete) {
                return;
              }
              // Skip failed upstream responses so 429/500 errors don't pollute turn baselines
              if (statusCode < 200 || statusCode >= 300) {
                return;
              }
              // N18: a generation that succeeded but whose request kvdiff could not read (an
              // undecodable or empty body) is not recorded. Count it, so a gate reports
              // insufficient data instead of judging the session as if it never happened.
              if (recordedReqBuf.length === 0) {
                countOutcome(sessionId, "unreadable");
                return;
              }

              let usage: TokenUsage;
              let responseId: string | null = null;
              let generationStatus: GenerationStatus;
              let providerError: string | null;
              if (sseParser) {
                if (sseDecodeFailure) {
                  // A stream kvdiff cannot read says nothing reliable about usage or completion.
                  countOutcome(sessionId, "unreadable");
                  logSkippedInspection(
                    `response to ${req.method} ${pathname}`,
                    `response_${sseDecodeFailure}`,
                    `content-encoding ${String(upstreamRes.headers["content-encoding"])}`
                  );
                  return;
                }
                const finished = sseParser.finish();
                usage = finished.usage;
                responseId = sseParser.responseId;
                providerError = finished.outcome.providerError;
                generationStatus = generationStatusOf(finished.outcome);
              } else {
                const respDecoded = decodeBody(
                  Buffer.concat(respChunks),
                  upstreamRes.headers["content-encoding"],
                  maxRequestBytes
                );
                if (respDecoded.status !== "identity" && respDecoded.status !== "decoded") {
                  // Compressed bytes are never parsed as JSON; without a readable body there is no turn.
                  countOutcome(sessionId, "unreadable");
                  logSkippedInspection(`response to ${req.method} ${pathname}`, `response_${respDecoded.reason}`, describeDecodeFailure(respDecoded));
                  return;
                }
                const parsedBody = parseProviderBody(
                  provider,
                  respDecoded.body.toString("utf8"),
                  route,
                  hasChoiceStream(provider, route) ? expectedChoiceCount(provider, route, requestObject()) : null
                );
                if (parsedBody.kind === "malformed") {
                  // An HTTP 2xx alone is not a complete generation: an unreadable body is no turn.
                  countOutcome(sessionId, "unreadable");
                  logSkippedInspection(
                    `response to ${req.method} ${pathname}`,
                    "response_malformed",
                    respBytes >= maxBufferedBytes
                      ? `body exceeds the ${maxBufferedBytes}-byte inspection buffer`
                      : "body is not a JSON object or array"
                  );
                  return;
                }
                usage = parsedBody.usage;
                responseId = extractResponseId(parsedBody.payload);
                providerError = parsedBody.providerError;
                generationStatus = parsedBody.generationStatus;
              }
              if (generationStatus !== "complete") {
                process.stderr.write(
                  `[kvdiff] ${req.method} ${pathname}: generation ${generationStatus}` +
                    `${providerError ? ` (${providerError})` : ""}; recorded, never used as a baseline\n`
                );
              }

              registerResponseId(responseId);
              const currObj = requestObject();
              const model = extractModelFromRequest(provider, normalized, currObj);
              // Compared with the request's own member, not with the fingerprint's key: a fingerprint
              // may hold a hash of a client's key instead of the key itself. The injected key is taken
              // out before the key is computed, never dropped from it afterwards (Neon U01): the key
              // can carry another identity too (a Responses `conversation`, T02), which stays.
              let keyedObj = currObj;
              if (injectedCacheKey !== null && currObj?.prompt_cache_key === injectedCacheKey) {
                const { prompt_cache_key: _injected, ...rest } = currObj;
                keyedObj = rest;
              }
              const fingerprint = extractConversationFingerprint(provider, recordedReqBuf, keyedObj);
              const ttl1h = provider === "anthropic" && cacheTtlMs(provider, currObj) === 60 * MINUTE_MS;
              const nowMs = Date.now();
              const rawBodyStr = recordedReqBuf.toString("utf8");
              // A continuation is compared with its parent: wait (bounded) if that is still being
              // recorded. The wait never delays the client, whose response has already ended.
              const parentWaitTimedOut = !(await waitForParentRecording(
                sessionId,
                provider,
                fingerprint.previousResponseId,
                recordingSeq,
                PARENT_RECORDING_WAIT_MS
              ));
              let comparedWith: TurnRecord | null = null;
              // This request diagnosed against a candidate baseline. Pure (it only reads the in-memory
              // bodies), so the store may call it on a provisional compaction comparison and then
              // build the turn against whichever baseline it keeps, memory-only bodies included.
              const diagnoseAgainst = (rawPrevTurn: TurnRecord | null): CacheDiagnosis => {
                const prevTurn =
                  rawPrevTurn && !rawPrevTurn.rawRequestBody && ephemeralBodies.has(rawPrevTurn.id)
                    ? { ...rawPrevTurn, rawRequestBody: ephemeralBodies.get(rawPrevTurn.id)! }
                    : rawPrevTurn;
                let prevBodyUnavailable: LocationUnavailableReason | null = null;
                if (prevTurn && !prevTurn.rawRequestBody && prevTurn.bodyStatus === "not_stored") {
                  prevBodyUnavailable =
                    firstEphemeralTurnId !== null && prevTurn.id >= firstEphemeralTurnId ? "evicted" : "restarted";
                }
                return diagnoseCacheBreak({
                  provider,
                  prevTurn,
                  currBody: recordedReqBuf,
                  currObj,
                  currModel: model,
                  currTimestampMs: nowMs,
                  currUsage: usage,
                  currRequestStartMs: startedAt,
                  prevBodyUnavailable,
                });
              };

              const turn = opts.store.recordTurnAtomic(
                sessionId,
                provider,
                fingerprint,
                (rawPrevTurn, turnIndex) => {
                  comparedWith = rawPrevTurn;
                  const diagnosis = diagnoseAgainst(rawPrevTurn);
                  // No cost here: the store prices the turn at requestStartedMs (see NewTurn).
                  return {
                    sessionId,
                    turnIndex,
                    timestampMs: nowMs,
                    requestStartedMs: startedAt,
                    responseId,
                    cacheTtl: cacheTtlPolicy(provider, currObj),
                    provider,
                    endpoint: pathname,
                    model,
                    statusCode,
                    latencyMs: Math.max(0, Math.round(nowMs - arrival.realMs)),
                    healed,
                    healChanges,
                    usage,
                    diagnosis,
                    generationStatus,
                    rawRequestBody: rawBodyStr,
                  };
                },
                { storeBody: !opts.noStoreBody, ttl1h, requestStartedMs: startedAt, diagnose: diagnoseAgainst }
              );

              // A08: warn only when the turn really was compared without its parent.
              if (parentWaitTimedOut && (comparedWith as TurnRecord | null)?.responseId !== fingerprint.previousResponseId) {
                logParentWait(pathname, PARENT_RECORDING_WAIT_MS, "recorded without its parent as baseline");
              }

              if (opts.noStoreBody) {
                firstEphemeralTurnId ??= turn.id;
                ephemeralBodies.set(turn.id, rawBodyStr);
                if (ephemeralBodies.size > MAX_EPHEMERAL_BODIES) {
                  const oldest = ephemeralBodies.keys().next().value;
                  if (oldest !== undefined) ephemeralBodies.delete(oldest);
                }
              }

              opts.onTurnRecorded?.(turn);
              // Session summaries are only for live UI clients; without one, recording does no aggregation.
              if (sseClients.size > 0) {
                const { rawRequestBody: _raw, ...turnSummary } = turn;
                const sessionSummary = opts.store.getLiveSessionSummary(sessionId);
                broadcastEvent({
                  type: "turn",
                  sessionId,
                  turnId: turn.id,
                  turnIndex: turn.turnIndex,
                  turn: turnSummary,
                  session: sessionSummary,
                });
              }
            } catch (persistErr) {
              countOutcome(sessionId, "failed");
              process.stderr.write(`[kvdiff] warning: failed to record turn: ${(persistErr as Error).message}\n`);
            } finally {
              settleRecording();
            }
          });

          upstreamRes.on("close", () => {
            // V01: gated on "end", not on `complete`: a response destroyed after its last byte
            // arrived but before it was read to its end is complete and still never ends.
            if (!upstreamEnded) {
              // "end" never fires for a cut stream, so nothing is left to record.
              settleRecording();
              upstreamErrored = true;
              sseDecompressor?.destroy();
              if (!res.destroyed) {
                res.destroy();
              }
            }
          });

          upstreamRes.on("error", (err) => {
            upstreamErrored = true;
            sseDecompressor?.destroy();
            if (!res.destroyed) {
              res.destroy(err);
            }
          });

          upstreamRes.on("aborted", () => {
            upstreamErrored = true;
            sseDecompressor?.destroy();
            if (!res.destroyed) {
              res.destroy();
            }
          });
        }
      );

      // Abort upstream immediately if client cancels/disconnects mid-stream
      res.on("close", () => {
        if (!res.writableFinished) {
          if (!upstreamEnded) {
            clientLeftEarly = true;
            // V01: a response paused for this client is cut here. Destroying the request alone
            // does not reach it once the upstream has closed its connection (Node then counts
            // the request as destroyed already), and it would stay paused, never end, and never
            // settle its recording.
            upstreamResponse?.destroy();
          }
          upstreamReq.destroy();
        }
      });

      upstreamReq.on("error", (err) => {
        if (!gotResponse) settleRecording();
        if (!res.headersSent) {
          const refused = upstreamErrorBody(err);
          res.writeHead(refused.status, { "content-type": "application/json" });
          if (!res.writableEnded) {
            res.end(JSON.stringify(refused.body));
          }
        } else if (!res.destroyed) {
          res.destroy(err);
        }
      });
      upstreamReq.on("close", () => {
        // Closed before any response arrived (e.g. the client went away first).
        if (!gotResponse) settleRecording();
      });

      if (forwardReqBuf.length > 0) {
        upstreamReq.write(forwardReqBuf);
      }
      upstreamReq.end();
    } catch (err) {
      settleRecording();
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ error: "kvdiff_proxy_error", message: (err as Error).message }));
      }
    }
  });

  const upstreams = [
    { label: "anthropic", url: opts.upstreamAnthropic },
    { label: "openai", url: opts.upstreamOpenAi },
    { label: "gemini", url: opts.upstreamGemini },
    { label: "local", url: opts.upstreamLocal },
  ];
  const probe = opts.selfTargetProbe ?? {};
  const bound = await listenAndVerifyProxyServer(server, host, opts.port, upstreams, probe);
  const boundPort = bound.port;
  for (const u of bound.unresolved) {
    unverifiedUpstreams.set(u.url, { ...u, check: null });
    try {
      process.stderr.write(
        `[kvdiff] warning: could not resolve ${describeUpstreamForLog(u.label, u.url)} at startup; ` +
          `it is checked for a loop back to kvdiff before its first request.\n`
      );
    } catch {
      // ignore
    }
  }
  listenerHosts = bound.listenerHosts;
  listenerPort = boundPort;
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const normHost = normalizeHostLiteral(host);
  // Nothing can connect to a wildcard address (Windows refuses it; a browser cannot open it): the
  // loopback address of the same family reaches the same listener.
  const clientHost = normHost === "0.0.0.0" ? "127.0.0.1" : normHost === "::" ? "[::1]" : formattedHost;
  const clientUrl = `http://${clientHost}:${boundPort}`;

  return {
    server,
    port: boundPort,
    url: `http://${formattedHost}:${boundPort}`,
    clientUrl,
    uiUrl: `${clientUrl}/?${TOKEN_QUERY_PARAM}=${accessToken}`,
    accessToken,
    drainRecordings,
    close: async (closeOpts?: { drainTimeoutMs?: number }) => {
      const drain = await drainRecordings(closeOpts?.drainTimeoutMs);
      if (!drain.drained) {
        process.stderr.write(
          `[kvdiff] warning: closing with ${drain.pending} turn recording(s) still in progress; they are not stored.\n`
        );
      }
      for (const client of sseClients) {
        client.end();
      }
      sseClients.clear();
      await closeListener(server);
    },
  };
}
