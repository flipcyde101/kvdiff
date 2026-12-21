import { describe, expect, it } from "vitest";
import { healRequestPayload, type HealOperation } from "../src/heal/canonicalize.js";

/*
 * H8 (round 7): the last shapes the operation tables let through without the structure the
 * provider requires. An optional call id that is present must be nonempty (Gemini), an assistant
 * chat message must carry something, and a recognised Responses built-in tool needs its required
 * members. Each is forwarded byte-for-byte with every heal flag on, and the reason names the path.
 */

type Provider = "anthropic" | "openai" | "gemini";

function request(operation: HealOperation, clock: string, extra: string): string {
  switch (operation) {
    case "openai.chat":
      return `{"model":"m",${extra.replace('"messages":[', `"messages":[{"role":"system","content":"Current time: ${clock}"},`)}}`;
    case "openai.responses":
      return `{"model":"m","instructions":"Current time: ${clock}",${extra}}`;
    default:
      return `{"systemInstruction":{"parts":[{"text":"Current time: ${clock}"}]},${extra}}`;
  }
}

const providerOf = (op: HealOperation): Provider => (op === "gemini.generateContent" ? "gemini" : "openai");

function healAll(operation: HealOperation, extra: string) {
  const provider = providerOf(operation);
  const body = request(operation, "09:05", extra);
  const res = healRequestPayload(provider, Buffer.from(body, "utf8"), {
    operation,
    sortTools: true,
    cacheKey: provider === "openai" ? "kvdiff-k" : undefined,
    healTimestamps: true,
    baselineBody: request(operation, "09:00", extra),
  });
  return { body, res };
}

const C_TOOLS = '"tools":[{"type":"function","function":{"name":"z"}},{"type":"function","function":{"name":"a"}}]';
const G_TOOLS = '"tools":[{"functionDeclarations":[{"name":"z"},{"name":"a"}]}]';
const gemini = (part: string) => `"contents":[{"role":"model","parts":[${part}]}],${G_TOOLS}`;
const chat = (message: string) => `"messages":[{"role":"user","content":"hi"},${message}],${C_TOOLS}`;
const responses = (tool: string) => `"input":"hi","tools":[{"type":"function","name":"z"},${tool}]`;

const UNSUPPORTED: Array<[HealOperation, string, string, RegExp]> = [
  // Gemini call ids: optional, but never empty
  ["gemini.generateContent", "functionCall with an empty id", gemini('{"functionCall":{"name":"lookup","id":"","args":{}}}'), /^contents\[0\]\.parts\[0\]\.functionCall\.id is not a nonempty string$/],
  ["gemini.generateContent", "function_call (snake case) with an empty id", gemini('{"function_call":{"name":"lookup","id":""}}'), /^contents\[0\]\.parts\[0\]\.function_call\.id is not a nonempty string$/],
  ["gemini.generateContent", "functionResponse with an empty id", gemini('{"functionResponse":{"name":"lookup","id":"","response":{}}}'), /^contents\[0\]\.parts\[0\]\.functionResponse\.id is not a nonempty string$/],
  ["gemini.generateContent", "functionCall whose id is a number", gemini('{"functionCall":{"name":"lookup","id":7}}'), /^contents\[0\]\.parts\[0\]\.functionCall\.id is not a nonempty string$/],
  // Chat assistant messages: something must be carried
  ["openai.chat", "assistant message with only a role", chat('{"role":"assistant"}'), /^messages\[2\] has none of content, tool_calls, function_call, refusal, audio$/],
  ["openai.chat", "assistant message with only a name", chat('{"role":"assistant","name":"bot"}'), /^messages\[2\] has none of /],
  ["openai.chat", "assistant message whose only payload is null content", chat('{"role":"assistant","content":null}'), /^messages\[2\] has none of /],
  ["openai.chat", "assistant message with null content and an empty tool_calls list", chat('{"role":"assistant","content":null,"tool_calls":[]}'), /^messages\[2\] has none of /],
  ["openai.chat", "assistant message with null function_call and null refusal", chat('{"role":"assistant","function_call":null,"refusal":null}'), /^messages\[2\] has none of /],
  ["openai.chat", "assistant audio reference without an id", chat('{"role":"assistant","audio":{}}'), /^messages\[2\]\.audio has no id$/],
  ["openai.chat", "assistant audio reference with an empty id", chat('{"role":"assistant","audio":{"id":""}}'), /^messages\[2\]\.audio\.id is not a nonempty string$/],
  // Responses built-in tools: the members the API requires
  ["openai.responses", "file_search without vector_store_ids", responses('{"type":"file_search"}'), /^tools\[1\] has no vector_store_ids$/],
  ["openai.responses", "file_search whose vector_store_ids holds a number", responses('{"type":"file_search","vector_store_ids":[7]}'), /^tools\[1\]\.vector_store_ids\[0\] is not a nonempty string$/],
  ["openai.responses", "computer_use_preview without a display size", responses('{"type":"computer_use_preview","environment":"browser"}'), /^tools\[1\] has no display_width$/],
  ["openai.responses", "computer_use_preview whose display_width is a string", responses('{"type":"computer_use_preview","display_width":"1024","display_height":768,"environment":"browser"}'), /^tools\[1\]\.display_width is not a number$/],
  ["openai.responses", "computer_use_preview without an environment", responses('{"type":"computer_use_preview","display_width":1024,"display_height":768}'), /^tools\[1\] has no environment$/],
  ["openai.responses", "code_interpreter without a container", responses('{"type":"code_interpreter"}'), /^tools\[1\] has no container$/],
  ["openai.responses", "code_interpreter whose container is a number", responses('{"type":"code_interpreter","container":7}'), /^tools\[1\]\.container is not a container id or an auto container$/],
  ["openai.responses", "code_interpreter with an untyped container object", responses('{"type":"code_interpreter","container":{}}'), /^tools\[1\]\.container has no string type$/],
  ["openai.responses", "code_interpreter with an empty container id", responses('{"type":"code_interpreter","container":""}'), /^tools\[1\]\.container is not a nonempty string$/],
  ["openai.responses", "mcp without a server reference", responses('{"type":"mcp","server_label":"docs"}'), /^tools\[1\] has none of server_url, connector_id$/],
  ["openai.responses", "mcp with an empty server_label", responses('{"type":"mcp","server_label":"","server_url":"https://example.test/mcp"}'), /^tools\[1\]\.server_label is not a nonempty string$/],
  ["openai.responses", "web_search whose search_context_size is a number", responses('{"type":"web_search","search_context_size":3}'), /^tools\[1\]\.search_context_size is not a string$/],
  ["openai.responses", "web_search_preview whose user_location is a string", responses('{"type":"web_search_preview","user_location":"here"}'), /^tools\[1\]\.user_location is not an object$/],
  ["openai.responses", "image_generation whose partial_images is a string", responses('{"type":"image_generation","partial_images":"2"}'), /^tools\[1\]\.partial_images is not a number$/],
];

describe("H8 (round 7): shapes missing required structure are forwarded byte-for-byte", () => {
  it.each(UNSUPPORTED)("%s: %s", (operation, _label, extra, reason) => {
    const { body, res } = healAll(operation, extra);
    expect(JSON.parse(body), "the fixture is valid JSON").toBeTypeOf("object");
    expect(res.body.toString("utf8")).toBe(body);
    expect(res.body.equals(Buffer.from(body, "utf8"))).toBe(true);
    expect(res.changes).toEqual([]);
    expect(res.skipped).toMatch(reason);
    // The reason is schema keys and indexes only: no value from the request.
    expect(res.skipped).not.toMatch(/09:0|lookup|docs|example\.test|browser/);
  });
});

const SUPPORTED: Array<[HealOperation, string, string]> = [
  ["gemini.generateContent", "functionCall and functionResponse with ids", gemini('{"functionCall":{"name":"lookup","id":"call-1","args":{}}},{"functionResponse":{"name":"lookup","id":"call-1","response":{}}}')],
  ["gemini.generateContent", "functionCall without an id", gemini('{"functionCall":{"name":"lookup","args":{}}}')],
  ["openai.chat", "assistant message with text", chat('{"role":"assistant","content":"hello"}')],
  ["openai.chat", "assistant message with empty text", chat('{"role":"assistant","content":""}')],
  ["openai.chat", "assistant message with null content and a tool call", chat('{"role":"assistant","content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"a","arguments":"{}"}}]}')],
  ["openai.chat", "assistant message with only tool calls", chat('{"role":"assistant","tool_calls":[{"id":"c1","type":"function","function":{"name":"a","arguments":"{}"}}]}')],
  ["openai.chat", "assistant message with a legacy function_call", chat('{"role":"assistant","content":null,"function_call":{"name":"a","arguments":"{}"}}')],
  ["openai.chat", "assistant message with a refusal", chat('{"role":"assistant","refusal":"no"}')],
  ["openai.chat", "assistant message that refers to earlier audio", chat('{"role":"assistant","audio":{"id":"audio_1"}}')],
  ["openai.responses", "file_search with vector stores", responses('{"type":"file_search","vector_store_ids":["vs_1"],"max_num_results":4}')],
  ["openai.responses", "computer_use_preview with its display", responses('{"type":"computer_use_preview","display_width":1024,"display_height":768,"environment":"browser"}')],
  ["openai.responses", "code_interpreter with an auto container", responses('{"type":"code_interpreter","container":{"type":"auto","file_ids":["f1"]}}')],
  ["openai.responses", "code_interpreter with a container id", responses('{"type":"code_interpreter","container":"cntr_1"}')],
  ["openai.responses", "mcp by server_url", responses('{"type":"mcp","server_label":"docs","server_url":"https://example.test/mcp","require_approval":"never"}')],
  ["openai.responses", "mcp by connector_id", responses('{"type":"mcp","server_label":"mail","connector_id":"connector_gmail"}')],
  ["openai.responses", "web_search with its options", responses('{"type":"web_search","search_context_size":"low","user_location":{"type":"approximate","country":"US"},"filters":null}')],
  ["openai.responses", "web_search_preview bare", responses('{"type":"web_search_preview"}')],
  ["openai.responses", "image_generation with options", responses('{"type":"image_generation","size":"1024x1024","partial_images":2}')],
  ["openai.responses", "local_shell", responses('{"type":"local_shell"}')],
];

describe("H8 (round 7): complete shapes still heal", () => {
  it.each(SUPPORTED)("%s: %s", (operation, _label, extra) => {
    const { body, res } = healAll(operation, extra);
    expect(JSON.parse(body), "the fixture is valid JSON").toBeTypeOf("object");
    expect(res.skipped).toBeUndefined();
    expect(res.changes).toContain("pinned volatile system timestamp to baseline");
  });
});
