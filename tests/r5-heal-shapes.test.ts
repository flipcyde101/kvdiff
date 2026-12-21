import { describe, expect, it } from "vitest";
import { healRequestPayload, type HealOperation } from "../src/heal/canonicalize.js";

/*
 * H8 (round 5): healing runs only when every item of every container it reads or reorders has
 * its operation's full supported shape: the discriminator AND the fields that discriminator
 * requires, with their types. Anything else is forwarded byte-for-byte with every healing flag
 * on, and the result says why.
 */

type Provider = "anthropic" | "openai" | "gemini";

/**
 * A request of `operation` whose system clock is `clock`, with `extra` spliced in as JSON members.
 * When `extra` brings its own Anthropic `system`, it replaces the default one: the body never has
 * two `system` members (a duplicate key would be refused for that reason instead).
 */
function request(operation: HealOperation, clock: string, extra: string): string {
  switch (operation) {
    case "anthropic.messages":
      return extra.includes('"system":') ? `{"model":"c",${extra}}` : `{"model":"c","system":"Current time: ${clock}",${extra}}`;
    case "openai.chat":
      return `{"model":"m",${extra.replace('"messages":[', `"messages":[{"role":"system","content":"Current time: ${clock}"},`)}}`;
    case "openai.responses":
      return `{"model":"m","instructions":"Current time: ${clock}",${extra}}`;
    default:
      return `{"systemInstruction":{"parts":[{"text":"Current time: ${clock}"}]},${extra}}`;
  }
}

const providerOf = (op: HealOperation): Provider => (op === "anthropic.messages" ? "anthropic" : op === "gemini.generateContent" ? "gemini" : "openai");

function healAll(operation: HealOperation, extra: string) {
  const body = request(operation, "09:05", extra);
  const res = healRequestPayload(providerOf(operation), Buffer.from(body, "utf8"), {
    operation,
    sortTools: true,
    cacheKey: providerOf(operation) === "openai" ? "kvdiff-k" : undefined,
    healTimestamps: true,
    // The baseline as it was forwarded (sorted the same way): the pin compares the tools as sent (U02).
    baselineBody: healRequestPayload(providerOf(operation), Buffer.from(request(operation, "09:00", extra), "utf8"), { operation, sortTools: true }).body.toString("utf8"),
  });
  return { body, res };
}

const A_TOOLS = '"tools":[{"name":"z","input_schema":{}},{"name":"a","input_schema":{}}]';
const C_TOOLS = '"tools":[{"type":"function","function":{"name":"z"}},{"type":"function","function":{"name":"a"}}]';
const R_TOOLS = '"tools":[{"type":"function","name":"z"},{"type":"function","name":"a"}]';
const G_TOOLS = '"tools":[{"functionDeclarations":[{"name":"z"},{"name":"a"}]}]';

/** [operation, label, extra members, optionally the schema path the skip reason must start with] */
const MALFORMED: Array<[HealOperation, string, string, RegExp?]> = [
  // --- OpenAI Responses: the reviewer's examples first
  ["openai.responses", "message item without a role", `"input":[{"type":"message","content":7}],${R_TOOLS}`],
  ["openai.responses", "input_text whose text is a number", `"input":[{"role":"user","content":[{"type":"input_text","text":7}]}],${R_TOOLS}`],
  ["openai.responses", "unknown item type", `"input":[{"type":"wizardry","id":"x"}],${R_TOOLS}`],
  ["openai.responses", "unknown content part type", `"input":[{"role":"user","content":[{"type":"input_magic","text":"x"}]}],${R_TOOLS}`],
  ["openai.responses", "message with type message and a bad role", `"input":[{"type":"message","role":"wizard","content":"x"}],${R_TOOLS}`],
  ["openai.responses", "role item whose type is not message", `"input":[{"type":"function_call","role":"user","content":"x"}],${R_TOOLS}`],
  ["openai.responses", "function_call without call_id", `"input":[{"type":"function_call","name":"f","arguments":"{}"}],${R_TOOLS}`],
  ["openai.responses", "function_call with object arguments", `"input":[{"type":"function_call","call_id":"c","name":"f","arguments":{}}],${R_TOOLS}`],
  ["openai.responses", "function_call_output without output", `"input":[{"type":"function_call_output","call_id":"c"}],${R_TOOLS}`],
  ["openai.responses", "reasoning without a summary list", `"input":[{"type":"reasoning","summary":"x"}],${R_TOOLS}`],
  ["openai.responses", "reasoning summary part with numeric text", `"input":[{"type":"reasoning","summary":[{"type":"summary_text","text":1}]}],${R_TOOLS}`],
  ["openai.responses", "output_text whose text is null", `"input":[{"role":"assistant","content":[{"type":"output_text","text":null}]}],${R_TOOLS}`],
  ["openai.responses", "unknown tool type", `"input":"hi","tools":[{"type":"function","name":"z"},{"type":"teleport"}]`],
  ["openai.responses", "function tool with non-object parameters", `"input":"hi","tools":[{"type":"function","name":"z","parameters":7},{"type":"function","name":"a"}]`],
  ["openai.responses", "custom tool without a name", `"input":"hi","tools":[{"type":"custom"},{"type":"function","name":"a"}]`],
  // --- OpenAI Chat Completions
  ["openai.chat", "text part with numeric text", `"messages":[{"role":"user","content":[{"type":"text","text":7}]}],${C_TOOLS}`],
  ["openai.chat", "unknown content part type", `"messages":[{"role":"user","content":[{"type":"hologram"}]}],${C_TOOLS}`],
  ["openai.chat", "image_url part without image_url", `"messages":[{"role":"user","content":[{"type":"image_url"}]}],${C_TOOLS}`],
  ["openai.chat", "tool call without a function name", `"messages":[{"role":"assistant","content":null,"tool_calls":[{"id":"c","type":"function","function":{"arguments":"{}"}}]}],${C_TOOLS}`],
  ["openai.chat", "tool_calls not a list", `"messages":[{"role":"assistant","content":null,"tool_calls":{}}],${C_TOOLS}`],
  ["openai.chat", "tool message without tool_call_id", `"messages":[{"role":"tool","content":"ok"}],${C_TOOLS}`],
  ["openai.chat", "unknown tool type", `"messages":[{"role":"user","content":"hi"}],"tools":[{"type":"function","function":{"name":"z"}},{"type":"web_search"}]`],
  ["openai.chat", "function parameters not an object", `"messages":[{"role":"user","content":"hi"}],"tools":[{"type":"function","function":{"name":"z","parameters":"x"}},{"type":"function","function":{"name":"a"}}]`],
  // --- Anthropic Messages
  ["anthropic.messages", "text block with numeric text", `"messages":[{"role":"user","content":[{"type":"text","text":7}]}],${A_TOOLS}`],
  ["anthropic.messages", "unknown block type", `"messages":[{"role":"user","content":[{"type":"hologram"}]}],${A_TOOLS}`],
  ["anthropic.messages", "tool_use without input", `"messages":[{"role":"assistant","content":[{"type":"tool_use","id":"t","name":"f"}]}],${A_TOOLS}`],
  ["anthropic.messages", "tool_result with numeric content", `"messages":[{"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":7}]}],${A_TOOLS}`],
  ["anthropic.messages", "tool_result with an unknown nested block", `"messages":[{"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":[{"type":"hologram"}]}]}],${A_TOOLS}`],
  ["anthropic.messages", "image block without source", `"messages":[{"role":"user","content":[{"type":"image"}]}],${A_TOOLS}`],
  ["anthropic.messages", "thinking block without signature", `"messages":[{"role":"assistant","content":[{"type":"thinking","thinking":"x"}]}],${A_TOOLS}`],
  ["anthropic.messages", "system block that is not text", `"messages":[{"role":"user","content":"hi"}],"system":[{"type":"image","source":{}}],${A_TOOLS}`, /^system\[0\] /],
  ["anthropic.messages", "unknown tool type", `"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"z"},{"type":"teleport","name":"a"}]`],
  ["anthropic.messages", "tool with non-object input_schema", `"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"z","input_schema":"x"},{"name":"a"}]`],
  // --- Gemini generateContent
  ["gemini.generateContent", "part with no recognised payload", `"contents":[{"role":"user","parts":[{}]}],${G_TOOLS}`],
  ["gemini.generateContent", "part with only an unknown member", `"contents":[{"role":"user","parts":[{"hologram":"x"}]}],${G_TOOLS}`],
  ["gemini.generateContent", "part with two payloads", `"contents":[{"role":"user","parts":[{"text":"x","functionCall":{"name":"f"}}]}],${G_TOOLS}`],
  ["gemini.generateContent", "functionCall without a name", `"contents":[{"role":"model","parts":[{"functionCall":{"args":{}}}]}],${G_TOOLS}`],
  ["gemini.generateContent", "inlineData not an object", `"contents":[{"role":"user","parts":[{"inlineData":"x"}]}],${G_TOOLS}`],
  ["gemini.generateContent", "unknown role", `"contents":[{"role":"wizard","parts":[{"text":"x"}]}],${G_TOOLS}`],
  ["gemini.generateContent", "tool entry with an unknown key", `"contents":[{"role":"user","parts":[{"text":"x"}]}],"tools":[{"functionDeclarations":[{"name":"z"},{"name":"a"}]},{"teleport":{}}]`],
  ["gemini.generateContent", "empty tool entry", `"contents":[{"role":"user","parts":[{"text":"x"}]}],"tools":[{"functionDeclarations":[{"name":"z"},{"name":"a"}]},{}]`],
];

describe("H8 (round 5): every malformed item stops every healing flag", () => {
  it.each(MALFORMED)("%s: %s is forwarded byte-for-byte", (operation, _label, extra, reason) => {
    const { body, res } = healAll(operation, extra);
    expect(JSON.parse(body), "the fixture is valid JSON").toBeTypeOf("object");
    if (reason) expect(res.skipped).toMatch(reason);
    expect(res.body.toString("utf8")).toBe(body);
    expect(res.changes).toEqual([]);
    expect(res.skipped).toMatch(/\S/);
    // Reasons name schema keys and indexes only, never request text.
    expect(res.skipped).not.toMatch(/09:0|hologram|wizard|teleport/);
  });
});

const VALID: Array<[HealOperation, string, string]> = [
  [
    "anthropic.messages",
    "a Claude Code style conversation",
    `"messages":[{"role":"user","content":[{"type":"text","text":"hi","cache_control":{"type":"ephemeral"}},{"type":"image","source":{"type":"base64","media_type":"image/png","data":"x"}}]},` +
      `{"role":"assistant","content":[{"type":"thinking","thinking":"t","signature":"s"},{"type":"redacted_thinking","data":"d"},{"type":"text","text":"ok"},{"type":"tool_use","id":"t1","name":"Read","input":{"p":1}}]},` +
      `{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":[{"type":"text","text":"r"}],"is_error":false},{"type":"tool_result","tool_use_id":"t2","content":"s"},{"type":"tool_result","tool_use_id":"t3"}]}],` +
      `"tools":[{"name":"z","description":"Z","input_schema":{"type":"object"}},{"type":"web_search_20250305","name":"web_search"},{"name":"a","input_schema":{},"cache_control":{"type":"ephemeral"}}]`,
  ],
  [
    "openai.chat",
    "a chat conversation with tool calls and images",
    `"messages":[{"role":"developer","content":[{"type":"text","text":"d"}]},{"role":"user","content":[{"type":"text","text":"hi"},{"type":"image_url","image_url":{"url":"u"}}]},` +
      `{"role":"assistant","content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"f","arguments":"{}"}}]},` +
      `{"role":"tool","tool_call_id":"c1","content":"ok"},{"role":"assistant","content":[{"type":"text","text":"x"},{"type":"refusal","refusal":"no"}]}],` +
      `"tools":[{"type":"function","function":{"name":"z","parameters":{"type":"object"},"strict":true}},{"type":"function","function":{"name":"a"}}]`,
  ],
  [
    "openai.responses",
    "a Codex style input list",
    `"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"hi"},{"type":"input_image","image_url":"u"}]},` +
      `{"type":"reasoning","id":"rs_1","summary":[{"type":"summary_text","text":"s"}],"encrypted_content":"e"},` +
      `{"type":"function_call","id":"fc_1","call_id":"c1","name":"shell","arguments":"{}"},{"type":"function_call_output","call_id":"c1","output":"ok"},` +
      `{"role":"assistant","content":[{"type":"output_text","text":"done","annotations":[]}]},{"role":"user","content":"again"},{"type":"item_reference","id":"msg_1"}],` +
      `"tools":[{"type":"function","name":"z","parameters":{"type":"object"},"strict":false},{"type":"function","name":"a","description":"A"}]`,
  ],
  [
    "gemini.generateContent",
    "a Gemini conversation with function calls",
    `"contents":[{"role":"user","parts":[{"text":"hi"},{"inlineData":{"mimeType":"image/png","data":"x"}}]},` +
      `{"role":"model","parts":[{"text":"t","thought":true},{"functionCall":{"name":"f","args":{}},"thoughtSignature":"s"}]},` +
      `{"role":"user","parts":[{"functionResponse":{"name":"f","response":{"ok":true}}}]},{"parts":[{"text":"no role"}]}],` +
      `"tools":[{"functionDeclarations":[{"name":"z"},{"name":"a"}]},{"googleSearch":{}}]`,
  ],
];

describe("H8 (round 5): supported shapes still heal under the stricter validator", () => {
  it.each(VALID)("%s: %s", (operation, _label, extra) => {
    const { res } = healAll(operation, extra);
    expect(res.skipped).toBeUndefined();
    expect(res.changes).toContain("pinned volatile system timestamp to baseline");
    expect(res.changes.some((c) => c.startsWith("reordered "))).toBe(true);
  });
});
