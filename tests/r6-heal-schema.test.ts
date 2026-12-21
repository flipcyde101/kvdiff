import { describe, expect, it } from "vitest";
import { healRequestPayload, type HealOperation } from "../src/heal/canonicalize.js";

/*
 * H8 / 6A02 (round 6): one schema table per operation. Every list reached through the table is
 * validated element by element, every variant needs its required members (or one of its required
 * alternatives), Anthropic built-in tools must belong to a known family, and tool names must be
 * nonempty. Anything the table does not recognise is forwarded byte-for-byte with every flag on.
 */

type Provider = "anthropic" | "openai" | "gemini";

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

const providerOf = (op: HealOperation): Provider => (op === "anthropic.messages" ? "anthropic" : op === "gemini.generateContent" ? "gemini" : "openai");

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

const UNSUPPORTED: Array<[HealOperation, string, string, RegExp]> = [
  // The reviewer's examples
  ["openai.responses", "function_call_output whose output list holds a number", `"input":[{"type":"function_call_output","call_id":"c","output":[7]}],${R_TOOLS}`, /^input\[0\]\.output\[0\] /],
  ["openai.responses", "input_image with neither image_url nor file_id", `"input":[{"role":"user","content":[{"type":"input_image","detail":"auto"}]}],${R_TOOLS}`, /^input\[0\]\.content\[0\] /],
  ["anthropic.messages", "invented date-suffixed built-in tool", `"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"z"},{"type":"teleport_20250101","name":"teleport"}]`, /^tools\[1\] /],
  // 6A02: empty tool names, every operation
  ["openai.responses", "function tool with an empty name", `"input":"hi","tools":[{"type":"function","name":""},{"type":"function","name":"a"}]`, /^tools\[0\]\.name /],
  ["openai.chat", "function tool with an empty name", `"messages":[{"role":"user","content":"hi"}],"tools":[{"type":"function","function":{"name":""}},{"type":"function","function":{"name":"a"}}]`, /^tools\[0\]\.function\.name /],
  ["anthropic.messages", "custom tool with an empty name", `"messages":[{"role":"user","content":"hi"}],"tools":[{"name":""},{"name":"a"}]`, /^tools\[0\]\.name /],
  ["gemini.generateContent", "declaration with an empty name", `"contents":[{"role":"user","parts":[{"text":"x"}]}],"tools":[{"functionDeclarations":[{"name":""},{"name":"a"}]}]`, /^tools\[0\]\.functionDeclarations\[0\]\.name /],
  // Nested lists and required alternatives elsewhere in the tables
  ["openai.responses", "custom_tool_call_output with an unknown part", `"input":[{"type":"custom_tool_call_output","call_id":"c","output":[{"type":"input_magic"}]}],${R_TOOLS}`, /^input\[0\]\.output\[0\] /],
  ["openai.responses", "input_file with no file reference", `"input":[{"role":"user","content":[{"type":"input_file","filename":"a.pdf"}]}],${R_TOOLS}`, /^input\[0\]\.content\[0\] /],
  ["openai.responses", "output_text annotation that is a number", `"input":[{"role":"assistant","content":[{"type":"output_text","text":"x","annotations":[7]}]}],${R_TOOLS}`, /^input\[0\]\.content\[0\]\.annotations\[0\] /],
  ["openai.responses", "mcp_list_tools whose tools list holds a number", `"input":[{"type":"mcp_list_tools","id":"l","server_label":"s","tools":[7]}],${R_TOOLS}`, /^input\[0\]\.tools\[0\] /],
  ["openai.responses", "computer_call_output with an untyped output", `"input":[{"type":"computer_call_output","call_id":"c","output":{}}],${R_TOOLS}`, /^input\[0\]\.output /],
  ["openai.responses", "function_call with an empty call_id", `"input":[{"type":"function_call","call_id":"","name":"f","arguments":"{}"}],${R_TOOLS}`, /^input\[0\]\.call_id /],
  ["openai.chat", "file part with no file reference", `"messages":[{"role":"user","content":[{"type":"file","file":{"filename":"a.pdf"}}]}],${C_TOOLS}`, /^messages\[1\]\.content\[0\]\.file /],
  ["openai.chat", "image_url part whose image_url has no url", `"messages":[{"role":"user","content":[{"type":"image_url","image_url":{}}]}],${C_TOOLS}`, /^messages\[1\]\.content\[0\]\.image_url /],
  ["anthropic.messages", "text citations list holding a number", `"messages":[{"role":"user","content":[{"type":"text","text":"x","citations":[7]}]}],${A_TOOLS}`, /^messages\[0\]\.content\[0\]\.citations\[0\] /],
  ["anthropic.messages", "web_search_tool_result list holding a number", `"messages":[{"role":"user","content":[{"type":"web_search_tool_result","tool_use_id":"t","content":[7]}]}],${A_TOOLS}`, /^messages\[0\]\.content\[0\]\.content\[0\] /],
  ["anthropic.messages", "image source of an unknown type", `"messages":[{"role":"user","content":[{"type":"image","source":{"type":"hologram"}}]}],${A_TOOLS}`, /^messages\[0\]\.content\[0\]\.source /],
  ["anthropic.messages", "tool cache_control that is not ephemeral", `"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"z"},{"name":"a","cache_control":{"type":"forever"}}]`, /^tools\[1\]\.cache_control/],
  ["gemini.generateContent", "inlineData without data", `"contents":[{"role":"user","parts":[{"inlineData":{"mimeType":"image/png"}}]}],${G_TOOLS}`, /^contents\[0\]\.parts\[0\]\.inlineData /],
];

describe("H8 / 6A02 (round 6): anything outside the operation's table is forwarded byte-for-byte", () => {
  it.each(UNSUPPORTED)("%s: %s", (operation, _label, extra, reason) => {
    const { body, res } = healAll(operation, extra);
    expect(JSON.parse(body), "the fixture is valid JSON").toBeTypeOf("object");
    expect(res.body.toString("utf8")).toBe(body);
    expect(res.changes).toEqual([]);
    expect(res.skipped).toMatch(reason);
    expect(res.skipped).not.toMatch(/09:0|hologram|teleport|magic|forever/);
  });

  it("a provider that does not own the operation is never healed with another provider's rules", () => {
    const { body, res } = healAll("openai.chat", `"messages":[{"role":"user","content":"hi"}],${C_TOOLS}`, "anthropic");
    expect(res.body.toString("utf8")).toBe(body);
    expect(res.skipped).toMatch(/\S/);
  });
});

const SUPPORTED: Array<[HealOperation, string, string]> = [
  ["openai.responses", "function_call_output with typed output parts", `"input":[{"type":"function_call_output","call_id":"c","output":[{"type":"input_text","text":"ok"},{"type":"input_image","file_id":"f"}]}],${R_TOOLS}`],
  ["anthropic.messages", "a known built-in tool family beside custom tools", `"messages":[{"role":"user","content":"hi"}],"tools":[{"name":"z"},{"type":"text_editor_20250728","name":"str_replace_based_edit_tool"},{"name":"a"}]`],
  ["anthropic.messages", "web search results and citations", `"messages":[{"role":"user","content":[{"type":"web_search_tool_result","tool_use_id":"t","content":[{"type":"web_search_result","url":"u","title":"t","encrypted_content":"e"}]},{"type":"text","text":"x","citations":[{"type":"web_search_result_location","cited_text":"c","url":"u"}]}]}],${A_TOOLS}`],
  ["openai.chat", "a file part by id", `"messages":[{"role":"user","content":[{"type":"file","file":{"file_id":"f"}}]}],${C_TOOLS}`],
  ["gemini.generateContent", "inline data and a file reference", `"contents":[{"role":"user","parts":[{"inlineData":{"mimeType":"image/png","data":"x"}},{"fileData":{"mimeType":"application/pdf","fileUri":"u"}}]}],${G_TOOLS}`],
];

describe("H8 (round 6): supported shapes still heal", () => {
  it.each(SUPPORTED)("%s: %s", (operation, _label, extra) => {
    const { res } = healAll(operation, extra);
    expect(res.skipped).toBeUndefined();
    expect(res.changes).toContain("pinned volatile system timestamp to baseline");
  });
});
