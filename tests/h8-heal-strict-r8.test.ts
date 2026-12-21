import { describe, expect, it } from "vitest";
import { healRequestPayload, type HealOperation } from "../src/heal/canonicalize.js";

/*
 * H8 (round 8): the operation tables are CLOSED. Healing runs only when every member of every
 * object the provider's format defines is one the table names, with its shape. A member no table
 * names (at the top level or inside a message, part, item or tool) is not understood, so the
 * request is forwarded byte-for-byte with every heal flag on, and the reason names only schema
 * keys and indexes. The round's residual shapes (an empty assistant refusal, a legacy function
 * message without content, executable code without a language) are refused too.
 */

type Provider = "anthropic" | "openai" | "gemini" | "local-openai";

function request(operation: HealOperation, clock: string, extra: string): string {
  switch (operation) {
    case "anthropic.messages":
      return `{"model":"c","system":"Current time: ${clock}",${extra}}`;
    case "openai.chat":
      return `{"model":"m",${extra.replace('"messages":[', `"messages":[{"role":"system","content":"Current time: ${clock}"},`)}}`;
    case "openai.responses":
      return `{"model":"m","instructions":"Current time: ${clock}",${extra}}`;
    default:
      return `{"systemInstruction":{"parts":[{"text":"Current time: ${clock}"}]},${extra}}`;
  }
}

const providerOf = (op: HealOperation): Provider =>
  op === "anthropic.messages" ? "anthropic" : op === "gemini.generateContent" ? "gemini" : "openai";

function healAll(operation: HealOperation, extra: string, provider: Provider = providerOf(operation)) {
  const body = request(operation, "09:05", extra);
  const res = healRequestPayload(provider, Buffer.from(body, "utf8"), {
    operation,
    sortTools: true,
    cacheKey: provider === "openai" ? "kvdiff-k" : undefined,
    healTimestamps: true,
    // The baseline as it was forwarded (sorted the same way): the pin compares the tools as sent (U02).
    baselineBody: healRequestPayload(provider, Buffer.from(request(operation, "09:00", extra), "utf8"), { operation, sortTools: true }).body.toString("utf8"),
  });
  return { body, res };
}

const A_TOOLS = '"tools":[{"name":"z","input_schema":{}},{"name":"a","input_schema":{}}]';
const C_TOOLS = '"tools":[{"type":"function","function":{"name":"z"}},{"type":"function","function":{"name":"a"}}]';
const R_TOOLS = '"tools":[{"type":"function","name":"z"},{"type":"function","name":"a"}]';
const G_TOOLS = '"tools":[{"functionDeclarations":[{"name":"z"},{"name":"a"}]}]';
const chat = (message: string) => `"messages":[{"role":"user","content":"hi"},${message}],${C_TOOLS}`;
const gemini = (part: string) => `"contents":[{"role":"model","parts":[${part}]}],${G_TOOLS}`;

const UNSUPPORTED: Array<[HealOperation, string, string, RegExp]> = [
  // The reviewer's residual examples
  ["openai.chat", "assistant message whose only payload is an empty refusal", chat('{"role":"assistant","refusal":""}'), /^messages\[2\] has none of /],
  ["openai.chat", "assistant message whose only payload is an empty content list", chat('{"role":"assistant","content":[]}'), /^messages\[2\] has none of /],
  ["openai.chat", "assistant message with an empty refusal and null content", chat('{"role":"assistant","content":null,"refusal":""}'), /^messages\[2\] has none of /],
  ["openai.chat", "legacy function message without content", chat('{"role":"function","name":"lookup"}'), /^messages\[2\] has no content$/],
  ["openai.chat", "legacy function message whose content is a part list", chat('{"role":"function","name":"lookup","content":[{"type":"text","text":"r"}]}'), /^messages\[2\]\.content is not a string or null$/],
  ["gemini.generateContent", "executableCode without a language", gemini('{"executableCode":{"code":"print(1)"}}'), /^contents\[0\]\.parts\[0\]\.executableCode has no language$/],
  ["gemini.generateContent", "executable_code without a language", gemini('{"executable_code":{"code":"print(1)"}}'), /^contents\[0\]\.parts\[0\]\.executable_code has no language$/],
  ["gemini.generateContent", "executableCode in a language Gemini does not run", gemini('{"executableCode":{"language":"COBOL","code":"x"}}'), /^contents\[0\]\.parts\[0\]\.executableCode\.language has an unsupported value$/],
  // Unknown members anywhere the format defines are refused by default
  ["anthropic.messages", "unknown top-level member", `"messages":[{"role":"user","content":"hi"}],"x_route":"fast",${A_TOOLS}`, /^body has an unsupported member$/],
  ["openai.chat", "unknown top-level member", `"x_route":"fast",${chat('{"role":"assistant","content":"ok"}')}`, /^body has an unsupported member$/],
  ["openai.responses", "unknown top-level member", `"input":"hi","x_route":"fast",${R_TOOLS}`, /^body has an unsupported member$/],
  ["gemini.generateContent", "unknown top-level member", `"x_route":"fast",${gemini('{"text":"x"}')}`, /^body has an unsupported member$/],
  ["openai.responses", "a stored prompt (it adds instructions kvdiff cannot see)", `"input":"hi","prompt":{"id":"pmpt_1"},${R_TOOLS}`, /^body has an unsupported member$/],
  ["gemini.generateContent", "cached content (it precedes the request's own)", `"cachedContent":"cachedContents/c1",${gemini('{"text":"x"}')}`, /^body has an unsupported member$/],
  ["anthropic.messages", "unknown member on a message", `"messages":[{"role":"user","content":"hi","x_note":"n"}],${A_TOOLS}`, /^messages\[0\] has an unsupported member$/],
  ["anthropic.messages", "unknown member on a text block", `"messages":[{"role":"user","content":[{"type":"text","text":"hi","x_note":"n"}]}],${A_TOOLS}`, /^messages\[0\]\.content\[0\] has an unsupported member$/],
  ["anthropic.messages", "unknown member on a tool_use block", `"messages":[{"role":"assistant","content":[{"type":"tool_use","id":"t","name":"f","input":{},"x_note":"n"}]}],${A_TOOLS}`, /^messages\[0\]\.content\[0\] has an unsupported member$/],
  ["anthropic.messages", "an unknown member beside known settings", `"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"z"},{"name":"a"}],"metadata":{},"stream":true,"temperature":0,"x_note":1`, /^body has an unsupported member$/],
  ["anthropic.messages", "unknown member on a custom tool", `"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"z","x_note":"n"},{"name":"a"}]`, /^tools\[0\] has an unsupported member$/],
  ["anthropic.messages", "a setting of another built-in family", `"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"z"},{"type":"bash_20250124","name":"bash","max_uses":3}]`, /^tools\[1\] has an unsupported member$/],
  ["anthropic.messages", "a tool that names a member twice", `"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"z","strict":true,"strict":false},{"name":"a"}]`, /^tools\[0\] has duplicate keys$/],
  ["openai.chat", "unknown member on a user message", chat('{"role":"user","content":"hi","x_note":"n"}'), /^messages\[2\] has an unsupported member$/],
  ["openai.chat", "unknown member on a content part", chat('{"role":"user","content":[{"type":"text","text":"hi","x_note":"n"}]}'), /^messages\[2\]\.content\[0\] has an unsupported member$/],
  ["openai.chat", "unknown member on a tool call", chat('{"role":"assistant","tool_calls":[{"id":"c","type":"function","function":{"name":"a","arguments":"{}"},"x_note":"n"}]}'), /^messages\[2\]\.tool_calls\[0\] has an unsupported member$/],
  ["openai.chat", "unknown member on a function definition", `"messages":[{"role":"user","content":"hi"}],"tools":[{"type":"function","function":{"name":"z","x_note":"n"}},{"type":"function","function":{"name":"a"}}]`, /^tools\[0\]\.function has an unsupported member$/],
  ["openai.responses", "unknown member on an input item", `"input":[{"type":"function_call","call_id":"c","name":"f","arguments":"{}","x_note":"n"}],${R_TOOLS}`, /^input\[0\] has an unsupported member$/],
  ["openai.responses", "unknown member on a message part", `"input":[{"role":"user","content":[{"type":"input_text","text":"hi","x_note":"n"}]}],${R_TOOLS}`, /^input\[0\]\.content\[0\] has an unsupported member$/],
  ["openai.responses", "unknown member on a function tool", `"input":"hi","tools":[{"type":"function","name":"z","x_note":"n"},{"type":"function","name":"a"}]`, /^tools\[0\] has an unsupported member$/],
  ["gemini.generateContent", "unknown member on a content", `"contents":[{"role":"user","parts":[{"text":"x"}],"x_note":"n"}],${G_TOOLS}`, /^contents\[0\] has an unsupported member$/],
  ["gemini.generateContent", "unknown member on a function call", gemini('{"functionCall":{"name":"f","args":{},"x_note":"n"}}'), /^contents\[0\]\.parts\[0\]\.functionCall has an unsupported member$/],
  ["gemini.generateContent", "unknown member on a function declaration", `"contents":[{"role":"user","parts":[{"text":"x"}]}],"tools":[{"functionDeclarations":[{"name":"z","x_note":"n"},{"name":"a"}]}]`, /^tools\[0\]\.functionDeclarations\[0\] has an unsupported member$/],
];

describe("H8 (round 8): a member no table names is refused, and the residual shapes too", () => {
  it.each(UNSUPPORTED)("%s: %s is forwarded byte-for-byte", (operation, _label, extra, reason) => {
    const { body, res } = healAll(operation, extra);
    expect(JSON.parse(body), "the fixture is valid JSON").toBeTypeOf("object");
    expect(res.body.equals(Buffer.from(body, "utf8"))).toBe(true);
    expect(res.changes).toEqual([]);
    expect(res.skipped).toMatch(reason);
    // The reason never quotes a key or value the request chose.
    expect(res.skipped).not.toMatch(/09:0|x_route|x_note|lookup|COBOL|fast|pmpt|cachedContents\//);
  });
});

const SUPPORTED: Array<[HealOperation, string, string, Provider?]> = [
  // Positive controls for the residual shapes
  ["openai.chat", "legacy function message with text content", chat('{"role":"function","name":"lookup","content":"result"}')],
  ["openai.chat", "legacy function message with null content", chat('{"role":"function","name":"lookup","content":null}')],
  ["openai.chat", "assistant message with a nonempty refusal", chat('{"role":"assistant","refusal":"no"}')],
  ["openai.chat", "assistant message with empty text (a real empty reply)", chat('{"role":"assistant","content":""}')],
  ["openai.chat", "assistant text with tool_calls null (SDK serialisation, R16)", chat('{"role":"assistant","content":"ok","tool_calls":null}')],
  ["gemini.generateContent", "executableCode with its language", gemini('{"executableCode":{"language":"PYTHON","code":"print(1)"}},{"codeExecutionResult":{"outcome":"OUTCOME_OK","output":"1"}}')],
  // Members the tables name
  [
    "anthropic.messages",
    "Claude Code's top-level settings and deferred tools",
    `"max_tokens":32000,"stream":true,"metadata":{"user_id":"u"},"thinking":{"type":"adaptive"},"context_management":{"edits":[]},"output_config":{"effort":"high"},` +
      `"messages":[{"role":"user","content":[{"type":"text","text":"hi","cache_control":{"type":"ephemeral","ttl":"1h"}}]}],` +
      `"tools":[{"name":"z","description":"Z","input_schema":{},"defer_loading":true},{"type":"web_search_20250305","name":"web_search","max_uses":3},{"name":"a","input_schema":{}}]`,
  ],
  [
    "anthropic.messages",
    "a document with a title and citations setting",
    `"messages":[{"role":"user","content":[{"type":"document","source":{"type":"text","media_type":"text/plain","data":"d"},"title":"T","citations":{"enabled":true}}]}],${A_TOOLS}`,
  ],
  [
    "openai.chat",
    "common Chat settings",
    `"temperature":0,"stream":true,"stream_options":{"include_usage":true},"tool_choice":"auto","parallel_tool_calls":false,"max_completion_tokens":100,${chat('{"role":"assistant","content":"ok"}')}`,
  ],
  [
    "openai.responses",
    "Codex style settings, statuses and a compaction item (R16)",
    `"stream":true,"store":false,"reasoning":{"effort":"high"},"include":["reasoning.encrypted_content"],"parallel_tool_calls":false,"tool_choice":"auto",` +
      `"input":[{"type":"compaction","encrypted_content":"e"},{"type":"message","role":"assistant","id":"msg_1","status":"completed","content":[{"type":"output_text","text":"x","annotations":[]}]},` +
      `{"type":"function_call","id":"fc_1","call_id":"c1","name":"shell","arguments":"{}","status":"completed"},{"type":"function_call_output","call_id":"c1","output":"ok"}],${R_TOOLS}`,
  ],
  ["gemini.generateContent", "generation settings in either spelling", `"generationConfig":{"temperature":0},"safety_settings":[],${gemini('{"text":"x"}')}`],
  ["openai.chat", "a local server's sampling settings", `"top_k":40,"min_p":0.05,"cache_prompt":true,${chat('{"role":"assistant","content":"ok"}')}`, "local-openai"],
];

describe("H8 (round 8): shapes the tables name still heal", () => {
  it.each(SUPPORTED)("%s: %s", (operation, _label, extra, provider) => {
    const { res } = healAll(operation, extra, provider);
    expect(res.skipped).toBeUndefined();
    expect(res.changes).toContain("pinned volatile system timestamp to baseline");
  });

  it("a local server's sampling setting is not an OpenAI one", () => {
    const { body, res } = healAll("openai.chat", `"top_k":40,${chat('{"role":"assistant","content":"ok"}')}`, "openai");
    expect(res.body.toString("utf8")).toBe(body);
    expect(res.skipped).toBe("body has an unsupported member");
  });
});
