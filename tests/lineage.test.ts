import { describe, it, expect, afterEach, vi } from "vitest";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KvStore } from "../src/store.js";
import { createProxyServer } from "../src/proxy/server.js";
import { extractConversationFingerprint, promptCacheKeyId } from "../src/diff/thread.js";
import type { ProviderKind, TurnRecord } from "../src/types.js";
import { closeServer, startMockUpstream } from "./helpers/http.js";

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>));
  });
}

/** Wait until the store holds `n` turns for the session (recording finishes after the client response). */
async function waitForTurns(store: KvStore, sessionId: string, n: number, timeoutMs = 3000): Promise<TurnRecord[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const turns = store.getSessionTurns(sessionId);
    if (turns.length >= n) return turns;
    if (Date.now() > deadline) throw new Error(`expected ${n} turns, have ${turns.length}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const chatUsage = {
  prompt_tokens: 2_000,
  prompt_tokens_details: { cached_tokens: 0 },
  completion_tokens: 10,
};

function turnFor(store: KvStore, sessionId: string, marker: string): TurnRecord {
  const t = store.getSessionTurns(sessionId).find((x) => x.rawRequestBody.includes(marker));
  if (!t) throw new Error(`no turn with ${marker}`);
  return t;
}

describe("H4: conversation isolation is independent of cache-routing keys", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function runInterleaved(healCacheKey: boolean): Promise<{ store: KvStore; session: string }> {
    const upstream = await startMockUpstream(async (req, res) => {
      await readJson(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "chatcmpl-x", model: "gpt-5", usage: chatUsage }));
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const session = `s-abA-${healCacheKey ? "key" : "nokey"}`;
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      healCacheKey,
      defaultSessionId: session,
      upstreamOpenAi: upstream.url,
    });
    cleanups.push(() => proxy.close());
    const post = (body: unknown) =>
      fetch(`${proxy.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }).then((r) => r.text());

    // 1. Main conversation A starts.
    await post({ model: "gpt-5", messages: [{ role: "system", content: "main" }, { role: "user", content: "A-first" }] });
    await waitForTurns(store, session, 1);
    // 2. Helper conversation B starts (same system prompt, different task).
    await post({ model: "gpt-5", messages: [{ role: "system", content: "main" }, { role: "user", content: "B-first" }] });
    await waitForTurns(store, session, 2);
    // 3. Main conversation A continues.
    await post({
      model: "gpt-5",
      messages: [
        { role: "system", content: "main" },
        { role: "user", content: "A-first" },
        { role: "assistant", content: "ok" },
        { role: "user", content: "A-third" },
      ],
    });
    await waitForTurns(store, session, 3);
    return { store, session };
  }

  it.each([false, true])("A, B, A picks A's turn 1 for A's turn 3 (heal-cache-key %s)", async (healCacheKey) => {
    const { store, session } = await runInterleaved(healCacheKey);
    const a3 = turnFor(store, session, "A-third");
    expect(a3.diagnosis.prevTurnIndex).toBe(turnFor(store, session, "A-first").turnIndex);
    if (healCacheKey) {
      // The key really was injected upstream, but it is routing, not identity.
      expect(a3.healChanges.some((c) => c.includes("prompt_cache_key"))).toBe(true);
    }
  });

  it("never stores an injected cache key as the conversation's explicit key", async () => {
    const { store, session } = await runInterleaved(true);
    const keys = (store as unknown as { db: DatabaseSync }).db
      .prepare("SELECT explicit_key FROM turns WHERE session_id = ?")
      .all(session) as Array<{ explicit_key: string | null }>;
    expect(keys.map((k) => k.explicit_key)).toEqual([null, null, null]);
  });

  it("the proxy itself withholds a key it injected, in whatever form a fingerprint holds keys", async () => {
    const upstream = await startMockUpstream(async (req, res) => {
      await readJson(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "chatcmpl-x", model: "gpt-5", usage: chatUsage }));
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    // What the proxy hands the store, before the store's own handling of keys.
    const recorded = vi.spyOn(store, "recordTurnAtomic");
    const session = "s-proxy-key";
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      healCacheKey: true,
      defaultSessionId: session,
      upstreamOpenAi: upstream.url,
    });
    cleanups.push(() => proxy.close());
    const post = (body: unknown) =>
      fetch(`${proxy.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }).then((r) => r.text());

    // kvdiff injects its routing key here ...
    await post({ model: "gpt-5", messages: [{ role: "user", content: "no key of its own" }] });
    await waitForTurns(store, session, 1);
    // ... and leaves a client's own key alone.
    await post({ model: "gpt-5", prompt_cache_key: "conv-1", messages: [{ role: "user", content: "its own key" }] });
    await waitForTurns(store, session, 2);

    const keys = recorded.mock.calls.map((call) => call[2].explicitKey);
    // The proxy knows what it injected: it does not rely on the fingerprint holding that key
    // verbatim (a fingerprint may hold only a hash of a client's key).
    expect(keys[0]).toBeNull();
    expect(keys[1]).not.toBeNull();
    expect(turnFor(store, session, "no key of its own").rawRequestBody).toContain(`kvdiff-${session}`);
  });
});

function seed(
  store: KvStore,
  sessionId: string,
  turnIndex: number,
  provider: ProviderKind,
  body: Record<string, unknown>,
  timestampMs = 1_000 + turnIndex
): TurnRecord {
  const raw = JSON.stringify(body);
  return store.recordTurn(
    {
      sessionId,
      turnIndex,
      timestampMs,
      provider,
      endpoint: provider === "anthropic" ? "/v1/messages" : "/v1/chat/completions",
      model: String(body.model ?? "m"),
      statusCode: 200,
      latencyMs: 1,
      healed: false,
      healChanges: [],
      usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, totalPromptTokens: 10 },
      costUsd: 0,
      diagnosis: {
        kind: "FIRST_TURN",
        byteOffset: null,
        jsonPath: null,
        prevSnippet: "",
        currSnippet: "",
        summary: "",
        wastedUsd: 0,
        cacheHitRate: 0,
      },
      rawRequestBody: raw,
    },
    extractConversationFingerprint(provider, Buffer.from(raw))
  );
}

function fp(provider: ProviderKind, body: Record<string, unknown>) {
  return extractConversationFingerprint(provider, Buffer.from(JSON.stringify(body)));
}

describe("H4: baseline candidates are constrained by provider, key and history continuity", () => {
  it("does not match a turn from another provider with the same first message", () => {
    const store = new KvStore(":memory:");
    seed(store, "p", 1, "openai", { model: "gpt-5", messages: [{ role: "user", content: "same" }] });
    const found = store.findBaselineTurn("p", "local-openai", fp("local-openai", {
      model: "gpt-5",
      messages: [{ role: "user", content: "same" }, { role: "assistant", content: "x" }, { role: "user", content: "y" }],
    }));
    expect(found).toBeNull();
    store.close();
  });

  it("does not fall back from a client-supplied key to another key's turns", () => {
    const store = new KvStore(":memory:");
    seed(store, "k", 1, "openai", { model: "gpt-5", prompt_cache_key: "conv-1", messages: [{ role: "user", content: "hi" }] });
    const other = fp("openai", {
      model: "gpt-5",
      prompt_cache_key: "conv-2",
      messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "x" }, { role: "user", content: "y" }],
    });
    expect(store.findBaselineTurn("k", "openai", other)).toBeNull();
    // The stored key is a hash of the client's value, never the value itself (N15).
    const same = { ...other, explicitKey: promptCacheKeyId("conv-1") };
    expect(store.findBaselineTurn("k", "openai", same)?.turnIndex).toBe(1);
    store.close();
  });

  it("uses a shared client key only for turns whose history continues", () => {
    const store = new KvStore(":memory:");
    // One client key shared by two conversations (e.g. a per-user key).
    seed(store, "sk", 1, "openai", { model: "gpt-5", prompt_cache_key: "user-1", messages: [{ role: "user", content: "A" }] });
    seed(store, "sk", 2, "openai", { model: "gpt-5", prompt_cache_key: "user-1", messages: [{ role: "user", content: "B" }] });
    const a3 = fp("openai", {
      model: "gpt-5",
      prompt_cache_key: "user-1",
      messages: [{ role: "user", content: "A" }, { role: "assistant", content: "x" }, { role: "user", content: "next" }],
    });
    expect(store.findBaselineTurn("sk", "openai", a3)?.turnIndex).toBe(1);
    store.close();
  });

  it("drops injected keys that older builds stored as conversation keys when a database is opened", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-h4-"));
    try {
      const dbPath = join(dir, "kv.db");
      const store = new KvStore(dbPath);
      seed(store, "inj", 1, "openai", { model: "gpt-5", messages: [{ role: "user", content: "A" }] });
      seed(store, "inj", 2, "openai", { model: "gpt-5", prompt_cache_key: "client-key", messages: [{ role: "user", content: "B" }] });
      store.close();
      // Simulate a database written by a build that recorded the injected key as identity (the
      // reopen recomputes every fingerprint from the stored bodies, see SCHEMA_VERSION).
      const raw = new DatabaseSync(dbPath);
      raw.exec("UPDATE turns SET explicit_key = 'kvdiff-inj', healed = 1; PRAGMA user_version = 0;");
      raw.exec("UPDATE turns SET explicit_key = 'client-key' WHERE turn_index = 2;");
      raw.close();
      const reopened = new KvStore(dbPath);
      const keys = reopened
        .getSessionTurns("inj")
        .map((t) => (reopened as unknown as { db: DatabaseSync }).db
          .prepare("SELECT explicit_key FROM turns WHERE id = ?")
          .get(t.id) as { explicit_key: string | null })
        .map((r) => r.explicit_key);
      expect(keys).toEqual([null, promptCacheKeyId("client-key")]);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a candidate with more messages than the request (not an ancestor)", () => {
    const store = new KvStore(":memory:");
    seed(store, "anc", 1, "anthropic", { model: "c", messages: [{ role: "user", content: "start" }] });
    seed(store, "anc", 2, "anthropic", {
      model: "c",
      messages: [{ role: "user", content: "start" }, { role: "assistant", content: "a" }, { role: "user", content: "b" }],
    });
    // A retry of the very first request: its ancestor is turn 1, not the longer turn 2.
    const retry = fp("anthropic", { model: "c", messages: [{ role: "user", content: "start" }] });
    expect(store.findBaselineTurn("anc", "anthropic", retry)?.turnIndex).toBe(1);
    store.close();
  });
});

const responsesUsage = { input_tokens: 2_000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5 };

/** The mock names each response after the request's input text: input "A1" -> id "resp_A1". */
function inputMarker(body: Record<string, unknown>): string {
  const input = body.input;
  if (typeof input === "string") return input;
  if (Array.isArray(input)) {
    const last = input[input.length - 1] as { content?: unknown };
    return String(last?.content ?? "");
  }
  return "none";
}

describe("M6: Responses API lineage and request-start ordering", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function startProxy(opts: {
    session: string;
    healCacheKey?: boolean;
    /** The mock upstream waits for this before it answers, so a test can hold one reply back. */
    beforeReply?: (body: Record<string, unknown>) => Promise<void> | void;
    stream?: boolean;
  }) {
    const upstream = await startMockUpstream(async (req, res) => {
      const body = await readJson(req);
      await opts.beforeReply?.(body);
      const id = `resp_${inputMarker(body)}`;
      if (opts.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id, status: "in_progress" } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n\n`);
        res.end(`data: ${JSON.stringify({ type: "response.completed", response: { id, status: "completed", usage: responsesUsage } })}\n\n`);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id, object: "response", status: "completed", model: "gpt-5", usage: responsesUsage }));
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      healCacheKey: opts.healCacheKey,
      defaultSessionId: opts.session,
      upstreamOpenAi: upstream.url,
    });
    cleanups.push(() => proxy.close());
    const post = (body: Record<string, unknown>) =>
      fetch(`${proxy.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5", instructions: "be brief", ...body }),
      }).then((r) => r.text());
    return { store, post };
  }

  const prevOf = (store: KvStore, session: string, marker: string): number | null | undefined =>
    turnFor(store, session, `"${marker}"`).diagnosis.prevTurnIndex;
  const indexOf = (store: KvStore, session: string, marker: string): number =>
    turnFor(store, session, `"${marker}"`).turnIndex;

  it.each([false, true])("resolves previous_response_id to the turn that produced it (streaming %s)", async (stream) => {
    const session = `s-resp-${stream}`;
    const { store, post } = await startProxy({ session, stream });
    await post({ input: "A1" });
    await waitForTurns(store, session, 1);
    await post({ input: "B1" });
    await waitForTurns(store, session, 2);
    await post({ previous_response_id: "resp_A1", input: "A2" });
    await waitForTurns(store, session, 3);
    await post({ previous_response_id: "resp_B1", input: "B2" });
    await waitForTurns(store, session, 4);
    await post({ previous_response_id: "resp_A2", input: "A3" });
    await waitForTurns(store, session, 5);
    await post({ previous_response_id: "resp_gone", input: "X" });
    await waitForTurns(store, session, 6);

    expect(turnFor(store, session, '"A1"').responseId).toBe("resp_A1");
    expect(prevOf(store, session, "A2")).toBe(indexOf(store, session, "A1"));
    expect(prevOf(store, session, "B2")).toBe(indexOf(store, session, "B1"));
    expect(prevOf(store, session, "A3")).toBe(indexOf(store, session, "A2"));
    // An unknown parent is not guessed from another chain.
    expect(turnFor(store, session, '"X"').diagnosis.kind).toBe("FIRST_TURN");
  });

  it("isolates concurrent subagents: interleaved, reverse completion, generated keys, distinct parent chains", async () => {
    const session = "s-concurrent";
    // A's follow-up is held until B's is recorded, so B completes first although A was sent first.
    // The order comes from these two signals, not from timing, so a busy machine cannot swap it.
    let a2Arrived!: () => void;
    const a2AtUpstream = new Promise<void>((r) => (a2Arrived = r));
    let releaseA2!: () => void;
    const a2Released = new Promise<void>((r) => (releaseA2 = r));
    const { store, post } = await startProxy({
      session,
      healCacheKey: true,
      beforeReply: (b) => {
        if (inputMarker(b) !== "A2") return;
        a2Arrived();
        return a2Released;
      },
    });
    cleanups.push(() => releaseA2()); // runs first, so a failed assertion does not leave A2 hanging
    await Promise.all([post({ input: "A1" }), post({ input: "B1" })]);
    await waitForTurns(store, session, 2);
    const a2 = post({ previous_response_id: "resp_A1", input: "A2" });
    await a2AtUpstream;
    await post({ previous_response_id: "resp_B1", input: "B2" });
    await waitForTurns(store, session, 3);
    releaseA2();
    await a2;
    await waitForTurns(store, session, 4);
    // Full-history follow-ups of both chains, sent together.
    await Promise.all([
      post({ input: [{ role: "user", content: "A1" }, { role: "assistant", content: "x" }, { role: "user", content: "A9" }] }),
      post({ input: [{ role: "user", content: "B1" }, { role: "assistant", content: "x" }, { role: "user", content: "B9" }] }),
    ]);
    await waitForTurns(store, session, 6);

    expect(indexOf(store, session, "B2")).toBeLessThan(indexOf(store, session, "A2")); // completion order reversed
    expect(prevOf(store, session, "A2")).toBe(indexOf(store, session, "A1"));
    expect(prevOf(store, session, "B2")).toBe(indexOf(store, session, "B1"));
    expect(prevOf(store, session, "A9")).toBe(indexOf(store, session, "A1"));
    expect(prevOf(store, session, "B9")).toBe(indexOf(store, session, "B1"));
  });

  it("orders baseline candidates by request start, not completion", async () => {
    const session = "s-start-order";
    const upstream = await startMockUpstream(async (req, res) => {
      const body = await readJson(req);
      const msgs = body.messages as Array<{ content: string }>;
      if (msgs[msgs.length - 1].content === "slow") await new Promise((r) => setTimeout(r, 150));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "msg_1", model: "c", usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } }));
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const proxy = await createProxyServer({ store, port: 0, heal: false, defaultSessionId: session, upstreamAnthropic: upstream.url });
    cleanups.push(() => proxy.close());
    const post = (last: string) =>
      fetch(`${proxy.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: "c",
          messages: [{ role: "user", content: "root" }, { role: "assistant", content: "a" }, { role: "user", content: last }],
        }),
      }).then((r) => r.text());
    await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "c", messages: [{ role: "user", content: "root" }] }),
    }).then((r) => r.text());
    await waitForTurns(store, session, 1);
    const slow = post("slow");
    await new Promise((r) => setTimeout(r, 30));
    const fast = post("fast");
    await Promise.all([slow, fast]);
    await waitForTurns(store, session, 3);
    // "fast" was sent after "slow" started, so it cannot be the cached prefix "slow" was sent with.
    expect(turnFor(store, session, '"slow"').diagnosis.prevTurnIndex).toBe(1);
    expect(turnFor(store, session, '"slow"').responseId).toBe("msg_1");
  });
});

describe("M6: a continuation that arrives before its streamed parent is recorded", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  /**
   * The parent stream delivers response.created and response.completed but its HTTP stream stays
   * open until released, as when a client acts on response.completed: the client has the parent's
   * ID while kvdiff cannot have recorded the parent yet.
   */
  async function setup(session: string, extra: Record<string, unknown> = {}) {
    let releaseParent!: () => void;
    const parentOpen = new Promise<void>((r) => (releaseParent = r));
    const seen: Array<Record<string, unknown>> = [];
    const upstream = await startMockUpstream(async (req, res) => {
      const body = await readJson(req);
      seen.push(body);
      const id = `resp_${inputMarker(body)}`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ type: "response.created", response: { id, status: "in_progress" } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "response.completed", response: { id, status: "completed", usage: responsesUsage } })}\n\n`);
      if (inputMarker(body) === "P1") await parentOpen;
      res.end();
    });
    cleanups.push(() => closeServer(upstream.server));
    const store = new KvStore(":memory:");
    cleanups.push(() => store.close());
    const proxy = await createProxyServer({
      store,
      port: 0,
      heal: false,
      defaultSessionId: session,
      upstreamOpenAi: upstream.url,
      ...extra,
    });
    cleanups.push(() => proxy.close());
    /** Resolves once response.completed arrived, without waiting for the HTTP stream to end. */
    const postUntilCompleted = async (body: Record<string, unknown>) => {
      const r = await fetch(`${proxy.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5", stream: true, ...body }),
      });
      const reader = r.body!.getReader();
      let text = "";
      while (!text.includes("response.completed")) {
        const { value, done } = await reader.read();
        if (done) break;
        text += Buffer.from(value).toString("utf8");
      }
      // Keep reading in the background (a cancelled read would abort the exchange and its turn).
      void (async () => {
        while (!(await reader.read()).done);
      })().catch(() => {});
    };
    return { store, proxy, seen, releaseParent, postUntilCompleted };
  }

  it("waits (bounded) for the pending parent's recording, so the child is compared with its parent", async () => {
    const session = "s-pending-parent";
    const { store, proxy, releaseParent, postUntilCompleted } = await setup(session);
    // Parent P1: its recording stays pending while its stream is open.
    await postUntilCompleted({ input: "P1", instructions: "be brief" });
    expect(store.getSessionTurns(session)).toHaveLength(0);
    // Child C1 continues P1 and completes (upstream and client) while P1 is still unrecorded.
    await postUntilCompleted({ previous_response_id: "resp_P1", input: "C1", instructions: "be brief" });
    await new Promise((r) => setTimeout(r, 50));
    releaseParent();
    expect((await proxy.drainRecordings(5000)).drained).toBe(true);
    const parent = turnFor(store, session, '"P1"');
    const child = turnFor(store, session, '"C1"');
    expect(child.diagnosis.kind).not.toBe("FIRST_TURN");
    expect(child.diagnosis.prevTurnIndex).toBe(parent.turnIndex);
    expect(parent.turnIndex).toBeLessThan(child.turnIndex);
  });

  it("--heal-timestamps pins a continuation against its pending parent's body", async () => {
    const session = "s-pending-heal";
    const { seen, releaseParent, postUntilCompleted } = await setup(session, { healTimestamps: true });
    await postUntilCompleted({ input: "P1", instructions: "Current time: 2026-12-17T09:00:00Z" });
    const child = postUntilCompleted({
      previous_response_id: "resp_P1",
      input: "C1",
      instructions: "Current time: 2026-12-17T09:05:00Z",
    });
    await new Promise((r) => setTimeout(r, 50));
    releaseParent();
    await child;
    expect(seen.map((b) => b.instructions)).toEqual(["Current time: 2026-12-17T09:00:00Z", "Current time: 2026-12-17T09:00:00Z"]);
  });
});

describe("M6: migration keeps lineage working after reopen", () => {
  it("migrates a v0.1.2 database, backfills fingerprints and resolves continuations after reopening", () => {
    const dir = mkdtempSync(join(tmpdir(), "kvdiff-m6-"));
    try {
      const dbPath = join(dir, "legacy.db");
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, label TEXT NOT NULL, command TEXT,
          healed INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL);
        CREATE TABLE turns (
          id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_index INTEGER NOT NULL,
          timestamp_ms INTEGER NOT NULL, provider TEXT NOT NULL, endpoint TEXT NOT NULL, model TEXT NOT NULL,
          status_code INTEGER NOT NULL, latency_ms INTEGER NOT NULL, healed INTEGER NOT NULL DEFAULT 0,
          heal_changes_json TEXT NOT NULL, usage_json TEXT NOT NULL, cost_usd REAL NOT NULL,
          cache_hit_rate REAL NOT NULL, wasted_usd REAL NOT NULL, break_kind TEXT NOT NULL,
          diagnosis_json TEXT NOT NULL, raw_request_body TEXT NOT NULL);
        INSERT INTO sessions VALUES ('old', 'legacy', NULL, 0, 1700000000000);
        INSERT INTO turns VALUES (1, 'old', 1, 1700000000000, 'anthropic', '/v1/messages', 'claude-sonnet-4-5',
          200, 120, 0, '[]', '{"inputTokens":100,"cacheReadTokens":0,"cacheWriteTokens":0,"outputTokens":10,"totalPromptTokens":100}',
          0.001, 0, 0, 'FIRST_TURN',
          '{"kind":"FIRST_TURN","byteOffset":null,"jsonPath":null,"prevSnippet":"","currSnippet":"","summary":"ok","wastedUsd":0,"cacheHitRate":0}',
          '{"model":"claude-sonnet-4-5","system":"legacy sys","messages":[{"role":"user","content":"legacy question"}]}');
        INSERT INTO turns VALUES (2, 'old', 2, 1700000001000, 'anthropic', '/v1/messages', 'claude-sonnet-4-5',
          200, 120, 0, '[]', '{"inputTokens":100,"cacheReadTokens":0,"cacheWriteTokens":0,"outputTokens":10,"totalPromptTokens":100}',
          0.001, 0, 0, 'FIRST_TURN',
          '{"kind":"FIRST_TURN","byteOffset":null,"jsonPath":null,"prevSnippet":"","currSnippet":"","summary":"ok","wastedUsd":0,"cacheHitRate":0}',
          '{"model":"claude-sonnet-4-5","system":"legacy sys","messages":[{"role":"user","content":"helper task"}]}');
      `);
      legacy.close();

      const first = new KvStore(dbPath);
      const cols = (first as unknown as { db: DatabaseSync }).db.prepare("PRAGMA table_info(turns)").all() as Array<{ name: string }>;
      expect(cols.map((c) => c.name)).toEqual(expect.arrayContaining(["response_id", "previous_response_id", "request_started_ms"]));
      // Record a Responses turn with its response id, then close.
      const raw = JSON.stringify({ model: "gpt-5", input: "fresh" });
      first.recordTurn({
        sessionId: "old",
        turnIndex: 3,
        timestampMs: 1700000002000,
        requestStartedMs: 1700000001500,
        responseId: "resp_fresh",
        provider: "openai",
        endpoint: "/v1/responses",
        model: "gpt-5",
        statusCode: 200,
        latencyMs: 1,
        healed: false,
        healChanges: [],
        usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, totalPromptTokens: 10 },
        costUsd: 0,
        diagnosis: { kind: "FIRST_TURN", byteOffset: null, jsonPath: null, prevSnippet: "", currSnippet: "", summary: "", wastedUsd: 0, cacheHitRate: 0 },
        rawRequestBody: raw,
      });
      first.close();

      const reopened = new KvStore(dbPath);
      // The legacy conversation continues: matched by its backfilled first-user hash, not the helper.
      const cont = fp("anthropic", {
        model: "claude-sonnet-4-5",
        system: "legacy sys",
        messages: [{ role: "user", content: "legacy question" }, { role: "assistant", content: "a" }, { role: "user", content: "more" }],
      });
      expect(reopened.findBaselineTurn("old", "anthropic", cont)?.turnIndex).toBe(1);
      // The stored response id survives the reopen and resolves a continuation.
      const next = fp("openai", { model: "gpt-5", previous_response_id: "resp_fresh", input: "again" });
      const parent = reopened.findBaselineTurn("old", "openai", next);
      expect(parent?.turnIndex).toBe(3);
      expect(parent?.responseId).toBe("resp_fresh");
      expect(parent?.requestStartedMs).toBe(1700000001500);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
