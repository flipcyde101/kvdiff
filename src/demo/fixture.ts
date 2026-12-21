import type { KvStore } from "../store.js";
import type { TokenUsage } from "../types.js";
import { diagnoseCacheBreak } from "../diff/diagnose.js";
import { healRequestPayload } from "../heal/canonicalize.js";

/**
 * The documentation a remote MCP server publishes with a tool: what it does, then each argument with
 * its rules. Remote servers ship long schemas, and these six carry about 12 KB each, so the tools and
 * system prompt hold as many bytes as the 78,000 prompt tokens the demo's usage gives them. That
 * keeps the fixture consistent: a part's bytes bound its tokens, and kvdiff confirms the turn 17
 * compaction only when the request's sizes can explain the measured prompt (Astra R04).
 */
function remoteTool(
  name: string,
  summary: string,
  server: string,
  args: Array<[name: string, type: string, doc: string]>
): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const [arg, type, doc] of args) {
    properties[arg] = {
      type,
      description:
        `${doc} ${server} validates ${arg} before the call runs and answers a malformed value with a structured error naming the ` +
        `argument, so the agent can correct it and retry without a second round trip. Leave ${arg} out to use the server default; ` +
        `the default is recorded in the response metadata so a later call can repeat it exactly. Values are case-sensitive and ` +
        `are never interpolated into a shell or a query string, and a value longer than the server limit is rejected, not cut.`,
    };
  }
  return {
    name,
    description:
      `${summary} Provided by the ${server} MCP server over its authenticated remote transport. Calls are rate limited per ` +
      `workspace; a limited call returns retry_after in seconds instead of failing the turn. Results are paginated with an opaque ` +
      `cursor and capped at 100 items a page, and every result carries the server's request id for support. Read-only calls are ` +
      `safe to retry; a call that changes state is idempotent when the same idempotency_key is sent again within 24 hours. ` +
      `Errors use one shape: a stable code, a message for people and the argument at fault, and a code marked retryable may be ` +
      `retried after the delay it names. Credentials never appear in a result, and the server redacts tokens found in content.`,
    input_schema: { properties, required: [args[0][0]], type: "object" },
  };
}

const ARG_DOCS: Array<[string, string, string]> = [
  ["owner", "string", "Account or organization that owns the resource, as it appears in its URL."],
  ["repo", "string", "Repository name without the owner prefix."],
  ["number", "number", "Numeric identifier of the item within its container."],
  ["state", "string", "Filter by lifecycle state: open, closed or all."],
  ["labels", "array", "Comma-separated label names; an item must carry every label listed."],
  ["assignee", "string", "Login of the person the item is assigned to, or none for unassigned items."],
  ["since", "string", "ISO 8601 timestamp; only items updated at or after it are returned."],
  ["sort", "string", "Sort key: created, updated or comments."],
  ["direction", "string", "Sort direction, asc or desc."],
  ["per_page", "number", "Page size between 1 and 100."],
  ["cursor", "string", "Opaque cursor from the previous page; omit it for the first page."],
  ["include_diff", "boolean", "Attach the unified diff of the change set to the result."],
  ["path", "string", "File path relative to the repository root, using forward slashes."],
  ["line", "number", "Line number in the new version of the file the comment applies to."],
  ["body", "string", "Markdown text of the comment or description."],
  ["event", "string", "Review outcome to submit: COMMENT, APPROVE or REQUEST_CHANGES."],
  ["team", "string", "Team key the item belongs to, such as CHK for checkout."],
  ["priority", "number", "Priority from 0 (none) to 4 (low), where 1 is urgent."],
  ["environment", "string", "Deployment environment the events were captured in."],
  ["timeout_ms", "number", "Upper limit for the call in milliseconds before it is abandoned."],
];

/** Every shared argument, each tool listing them from its own first one. */
const argsFor = (start: number): Array<[string, string, string]> =>
  Array.from({ length: ARG_DOCS.length }, (_, i) => ARG_DOCS[(start + i) % ARG_DOCS.length]);

function buildMcpTools(shuffled: boolean): Array<Record<string, unknown>> {
  const baseTools = [
    { name: "bash_exec", description: "Execute a shell command in the workspace.", input_schema: { properties: { cmd: { type: "string" } }, type: "object" } },
    { name: "edit_file", description: "Apply a surgical replacement edit to a file.", input_schema: { properties: { path: { type: "string" }, target: { type: "string" } }, type: "object" } },
    { name: "git_diff", description: "Inspect unstaged and staged git hunks.", input_schema: { properties: { base: { type: "string" } }, type: "object" } },
    { name: "git_status", description: "Check branch state and modified files.", input_schema: { properties: { short: { type: "boolean" } }, type: "object" } },
    { name: "grep_search", description: "Search files with ripgrep regex.", input_schema: { properties: { query: { type: "string" } }, type: "object" } },
    { name: "list_dir", description: "List directory contents and file sizes.", input_schema: { properties: { dir: { type: "string" } }, type: "object" } },
    { name: "mcp_db_query", description: "Run read-only SQL query against staging Postgres.", input_schema: { properties: { sql: { type: "string" } }, type: "object" } },
    { name: "mcp_db_schema", description: "Inspect table schemas and indexes.", input_schema: { properties: { table: { type: "string" } }, type: "object" } },
    { name: "mcp_docker_logs", description: "Tail container logs from local Docker Compose.", input_schema: { properties: { service: { type: "string" } }, type: "object" } },
    // From here on the remote servers' tools, with the documentation those servers publish.
    remoteTool("mcp_github_get_pr", "Fetch GitHub pull request metadata and diff.", "github", argsFor(0)),
    remoteTool("mcp_github_list_issues", "List open issues in the repository.", "github", argsFor(3)),
    remoteTool("mcp_github_review", "Post inline review comments on a GitHub PR.", "github", argsFor(6)),
    remoteTool("mcp_linear_issue", "Read or update a Linear ticket status.", "linear", argsFor(9)),
    remoteTool("mcp_playwright_snap", "Capture DOM snapshot from local dev server.", "playwright", argsFor(12)),
    remoteTool("mcp_sentry_errors", "Query recent production stack traces.", "sentry", argsFor(15)),
  ];

  if (!shuffled) return baseTools;

  // Simulate mcp-github reconnecting and re-registering tools in a different order at index 9..14
  const copy = [...baseTools];
  const [ghReview] = copy.splice(11, 1);
  const [ghPr] = copy.splice(9, 1);
  copy.splice(14, 0, ghReview);
  copy.splice(13, 0, ghPr);
  return copy;
}

/**
 * Claude Code's /compact summary for turn 17, as long as a real one: about 6,000 bytes, enough to
 * hold the 4,800 tokens the demo's usage reports as written to the cache with the next prompt.
 */
const COMPACT_SUMMARY = [
  "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below:",
  "",
  "Analysis:",
  "The user asked for an audit of checkout webhook idempotency and a fix for a duplicate charge race. I read the Stripe webhook handler, the idempotency middleware, the payments repository and their tests, reproduced the race in a test, fixed it with a per-event lock, and ran the suites until they passed.",
  "",
  "Summary:",
  "1. Primary Request and Intent:",
  "   Audit checkout webhook idempotency in the checkout-service monorepo and fix the race that charged some customers twice. Follow strict TDD (a failing test before each change), avoid unverified assumptions, and keep database migrations reversible.",
  "",
  "2. Key Technical Concepts:",
  "   - Stripe delivers a webhook event at least once and may deliver the same event twice within milliseconds, from different edge regions.",
  "   - The idempotency middleware checked processed_events and then inserted the event id in a second statement, so two deliveries could both pass the check before either insert committed.",
  "   - A Postgres advisory lock keyed on a hash of the event id (pg_advisory_xact_lock) serializes deliveries of one event without blocking other events.",
  "   - The insert into processed_events now uses ON CONFLICT DO NOTHING and the handler proceeds only when a row was inserted, so the check and the claim are one statement.",
  "   - Charges are created with the Stripe idempotency key checkout:<order id>:<attempt>, so a retried charge request cannot create a second charge either.",
  "   - The handler answers Stripe within its 10 second limit: the lock is per event, so a second delivery waits only for the first one's transaction, which takes about 30 ms in the test database.",
  "   - Refund and dispute events go through the same claim, because the incident showed the same double delivery for charge.refunded.",
  "",
  "3. Files and Code Sections:",
  "   - src/webhooks/stripe.ts: the handler. It now opens a transaction, takes the advisory lock for the event id, claims the event with the conditional insert and returns 200 without side effects when the claim fails. The signature check still runs first, outside the transaction.",
  "   - src/webhooks/idempotency.ts: the middleware. The separate exists() check was removed; claimEvent(tx, eventId) returns true only for the first delivery.",
  "   - src/payments/repository.ts: createCharge() now takes the transaction, so the charge row and the event claim commit together or not at all.",
  "   - migrations/20261120_processed_events_unique.sql: adds the unique index on processed_events(event_id); the down migration drops it. Checked that the table holds no duplicate ids before the index is created.",
  "   - test/webhooks/stripe.race.test.ts: new. Replays one checkout.session.completed event through two concurrent handler calls against the test database and asserts one charge, one processed_events row and two 200 responses.",
  "   - test/webhooks/idempotency.test.ts: updated for claimEvent(); covers a first delivery, a repeat and a delivery after the lock holder rolled back.",
  "   - src/webhooks/refunds.ts: charge.refunded and charge.dispute.created now call claimEvent() inside the same transaction as their ledger entries, matching the checkout handler.",
  "   - docs/runbooks/webhooks.md: added how to find a doubly delivered event in the logs (same event id, two request ids) and how to check that only one charge exists for it.",
  "   - test/fixtures/stripe/checkout_session_completed.json: a signed sample event taken from the Stripe CLI, with the customer and card details replaced by test values.",
  "",
  "4. Errors and fixes:",
  "   - The first race test passed against the old code because both calls shared one connection; it now uses two pool connections, and it failed against the old code before the fix, as intended.",
  "   - The unique index migration failed on the staging snapshot, which held 3 duplicate event ids from the incident; the migration now removes exact duplicates first and logs their ids. The user approved that step.",
  "   - A lint rule rejected the floating promise in the handler's error path; the rollback is awaited now.",
  "   - The advisory lock key first used the event id's string hash from JavaScript, which differs between Node versions; it now uses hashtext(event_id) in SQL, so every instance computes the same key.",
  "   - The payments suite timed out once on CI because the race test left a transaction open after a failed assertion; the test now releases both connections in a finally block.",
  "",
  "5. Problem Solving:",
  "   The duplicate charges were confirmed as the double-delivery race: the two charges in the incident report share one event id and were created 40 ms apart. With the lock and the conditional claim, the race test passes 200 runs in a row, and the full webhook and payments suites pass.",
  "",
  "6. All user messages:",
  "   - Audit checkout webhook idempotency and fix duplicate charge race condition.",
  "   - Use an advisory lock rather than a table lock, the webhook table is hot.",
  "   - OK to delete the exact duplicates in the migration, log their ids.",
  "",
  "7. Pending Tasks:",
  "   - Add a regression test that replays the same webhook twice in parallel through the HTTP layer, not only the handler.",
  "   - Open a PR with the fix, the migration and the tests once that test passes.",
  "   - Ask the user whether the 3 customers charged twice in the incident should be refunded by the support team or by a one-off script; nothing has been refunded yet.",
  "   - After the PR merges, watch the webhook error rate and the processed_events conflict count on the dashboard for a day.",
  "",
  "8. Current Work:",
  "   The handler-level race test and all suites pass. The next step is the HTTP-level replay test the user asked for, using the test server and two concurrent requests with the same signed payload.",
  "",
  "9. Optional Next Step:",
  "   Write test/webhooks/stripe.http-race.test.ts: start the test server, sign one event payload with the test webhook secret, send it twice concurrently, and assert one charge and two 200 responses. Run it against the fixed code, then confirm it fails with the lock removed.",
].join("\n");

export function seedDemoSession(store: KvStore): string {
  const now = Date.now();
  const baseTs = now - 16 * 22_000;
  const sessionId = "demo-claude-mcp";

  store.createSession({
    id: sessionId,
    label: "claude-code · checkout-refactor (15 MCP tools)",
    command: "kvdiff -- claude",
    healed: false,
    createdAtMs: baseTs,
  });

  const model = "claude-sonnet-4-5";
  const systemPrompt =
    "You are an expert TypeScript systems engineer working on the checkout-service monorepo. Follow strict TDD, avoid unverified assumptions, and keep database migrations reversible.";
  const messages: Array<{ role: string; content: string }> = [];

  // Turn 17: Claude Code /compact replaced the 16 earlier messages with a summary.
  const COMPACT_TURN = 17;
  for (let turn = 1; turn <= COMPACT_TURN; turn++) {
    const isCompactTurn = turn === COMPACT_TURN;
    if (isCompactTurn) {
      messages.splice(0, messages.length, {
        role: "user",
        content: COMPACT_SUMMARY,
      }, {
        role: "user",
        content: "Add a regression test that replays the same webhook twice in parallel.",
      });
    } else {
      messages.push({
        role: turn % 2 === 1 ? "user" : "assistant",
        content:
          turn === 1
            ? "Audit checkout webhook idempotency and fix duplicate charge race condition."
            : `Turn ${turn}: inspected src/webhooks/stripe.ts and verified lock-key isolation.`,
      });
    }

    const isTurn14Bust = turn === 14;
    const isHealedTurn = turn >= 15;
    const rawPayload = Buffer.from(
      JSON.stringify({
        model,
        max_tokens: 4096,
        system: systemPrompt,
        // By the compaction the MCP servers had settled, so the tools arrive in name order already.
        tools: buildMcpTools((isTurn14Bust || isHealedTurn) && !isCompactTurn),
        messages: [...messages],
      }),
      "utf8"
    );

    let effectiveBody: Buffer = rawPayload;
    let healed = false;
    let healChanges: string[] = [];
    if (isHealedTurn) {
      const res = healRequestPayload("anthropic", rawPayload);
      effectiveBody = res.body;
      healed = res.changes.length > 0;
      healChanges = res.changes;
    }

    // 78,000 tokens of tools + system prompt, then about 2,400 tokens per message.
    const totalPrompt = 78_000 + messages.length * 2_400;
    let usage: TokenUsage;
    if (isCompactTurn) {
      // Tools and system prompt still hit; the two rewritten messages are cached once more.
      usage = {
        inputTokens: 160,
        cacheReadTokens: 78_000,
        cacheWriteTokens: totalPrompt - 78_000 - 160,
        outputTokens: 520,
        totalPromptTokens: totalPrompt,
      };
    } else if (turn === 1) {
      usage = {
        inputTokens: 1_200,
        cacheReadTokens: 0,
        cacheWriteTokens: totalPrompt - 1_200,
        outputTokens: 640,
        totalPromptTokens: totalPrompt,
      };
    } else if (isTurn14Bust) {
      // Cache completely invalidated by mcp-github tool reorder!
      usage = {
        inputTokens: 2_100,
        cacheReadTokens: 0,
        cacheWriteTokens: totalPrompt - 2_100,
        outputTokens: 520,
        totalPromptTokens: totalPrompt,
      };
    } else if (turn === 15) {
      // --heal restored deterministic tool order -> 97% cache hit!
      const cacheRead = Math.round(totalPrompt * 0.97);
      usage = {
        inputTokens: totalPrompt - cacheRead,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: 0,
        outputTokens: 480,
        totalPromptTokens: totalPrompt,
      };
    } else {
      const cacheRead = Math.round(totalPrompt * 0.94);
      const cacheWrite = Math.round(totalPrompt * 0.04);
      usage = {
        inputTokens: totalPrompt - cacheRead - cacheWrite,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        outputTokens: 410 + turn * 15,
        totalPromptTokens: totalPrompt,
      };
    }

    const lastTurn = store.getLastTurn(sessionId);
    // The demo's turns are one conversation in order: each extends the one before it, and the
    // compacted request continues the turn before it (what the live store proves from history).
    const prevTurn = lastTurn ? { ...lastTurn, baselineRelation: isCompactTurn ? ("predecessor" as const) : ("ancestor" as const) } : null;
    const ts = baseTs + turn * 20_000;
    const diagnosis = diagnoseCacheBreak({
      provider: "anthropic",
      prevTurn,
      currBody: effectiveBody,
      currModel: model,
      currTimestampMs: ts,
      currUsage: usage,
    });

    store.recordTurn({
      sessionId,
      turnIndex: turn,
      timestampMs: ts,
      provider: "anthropic",
      endpoint: "/v1/messages",
      model,
      statusCode: 200,
      latencyMs: isTurn14Bust ? 2_480 : 620 + (turn % 5) * 90,
      healed,
      healChanges,
      usage,
      diagnosis,
      rawRequestBody: effectiveBody.toString("utf8"),
    });
  }

  // Bonus second demo session: Antigravity / Gemini 2.5 Pro catching a volatile timestamp in systemInstruction
  const geminiSessionId = "demo-antigravity-gemini";
  store.createSession({
    id: geminiSessionId,
    label: "antigravity · gemini-3.1-pro-preview (volatile systemInstruction)",
    command: "kvdiff serve --port 4318",
    healed: false,
    createdAtMs: baseTs - 60_000,
  });

  const gModel = "gemini-3.1-pro-preview";
  for (let t = 1; t <= 5; t++) {
    const volatile = t === 4;
    const gBody = Buffer.from(
      JSON.stringify({
        systemInstruction: {
          parts: [
            {
              text: volatile
                ? "Antigravity agent context | local_time=2026-11-21T03:24:11Z"
                : "Antigravity agent context | local_time=2026-11-21T03:20:00Z",
            },
          ],
        },
        contents: Array.from({ length: t }, (_, idx) => ({
          role: idx % 2 === 0 ? "user" : "model",
          parts: [{ text: `Step ${idx + 1}: verify cache behavior` }],
        })),
      }),
      "utf8"
    );

    const totalPrompt = 52_000 + t * 3_000;
    const cacheRead = t === 1 || volatile ? 0 : Math.round(totalPrompt * 0.92);
    const usage: TokenUsage = {
      inputTokens: totalPrompt - cacheRead,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: 0,
      outputTokens: 380,
      totalPromptTokens: totalPrompt,
    };
    const prevTurn = store.getLastTurn(geminiSessionId);
    const ts = baseTs - 60_000 + t * 18_000;
    const diagnosis = diagnoseCacheBreak({
      provider: "gemini",
      prevTurn,
      currBody: gBody,
      currModel: gModel,
      currTimestampMs: ts,
      currUsage: usage,
    });

    store.recordTurn({
      sessionId: geminiSessionId,
      turnIndex: t,
      timestampMs: ts,
      provider: "gemini",
      endpoint: "/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent",
      model: gModel,
      statusCode: 200,
      latencyMs: volatile ? 1_920 : 540,
      healed: false,
      healChanges: [],
      usage,
      diagnosis,
      rawRequestBody: gBody.toString("utf8"),
    });
  }

  return sessionId;
}
