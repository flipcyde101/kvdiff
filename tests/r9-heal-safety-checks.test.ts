import { describe, expect, it } from "vitest";
import { healRequestPayload } from "../src/heal/canonicalize.js";

/*
 * Astra round 9 9A01 (a regression of the round 8 table closing): a Responses computer call's
 * `pending_safety_checks` entries lost their required `id` and became opaque objects, and the new
 * `acknowledged_safety_checks` on a computer call output was opaque too. Each entry is again a
 * closed record: a nonempty `id`, and optional `code` and `message`.
 */

const responsesRequest = (clock: string, extra: string) =>
  `{"model":"m","instructions":"Current time: ${clock}",${extra},"tools":[{"type":"function","name":"z"},{"type":"function","name":"a"}]}`;

function healAll(extra: string) {
  const body = responsesRequest("09:05", extra);
  const res = healRequestPayload("openai", Buffer.from(body, "utf8"), {
    operation: "openai.responses",
    sortTools: true,
    cacheKey: "kvdiff-k",
    healTimestamps: true,
    baselineBody: responsesRequest("09:00", extra),
  });
  return { body, res };
}

const computerCall = (checks: string) =>
  `"input":[{"type":"computer_call","id":"cu_1","call_id":"call_1","status":"completed","action":{"type":"screenshot"},"pending_safety_checks":${checks}}]`;
const computerOutput = (checks: string) =>
  `"input":[{"type":"computer_call_output","call_id":"call_1","output":{"type":"computer_screenshot","file_id":"f"},"acknowledged_safety_checks":${checks}}]`;

const REFUSED: Array<[string, string, RegExp]> = [
  ["a pending safety check without an id (the reviewer's example)", computerCall("[{}]"), /^input\[0\]\.pending_safety_checks\[0\] has no id$/],
  ["a pending safety check with a numeric id", computerCall('[{"id":5}]'), /^input\[0\]\.pending_safety_checks\[0\]\.id is not a nonempty string$/],
  ["a pending safety check with an empty id", computerCall('[{"id":""}]'), /^input\[0\]\.pending_safety_checks\[0\]\.id is not a nonempty string$/],
  ["a pending safety check with an unknown member", computerCall('[{"id":"sc_1","x_note":"n"}]'), /^input\[0\]\.pending_safety_checks\[0\] has an unsupported member$/],
  ["a pending safety check with a code that is not a string", computerCall('[{"id":"sc_1","code":3}]'), /^input\[0\]\.pending_safety_checks\[0\]\.code is not a string$/],
  ["a pending safety check that is a string", computerCall('["sc_1"]'), /^input\[0\]\.pending_safety_checks\[0\] is not an object$/],
  ["an acknowledged safety check without an id", computerOutput("[{}]"), /^input\[0\]\.acknowledged_safety_checks\[0\] has no id$/],
  ["an acknowledged safety check with an unknown member", computerOutput('[{"id":"sc_1","x_note":"n"}]'), /^input\[0\]\.acknowledged_safety_checks\[0\] has an unsupported member$/],
];

describe("Astra r9 9A01: computer-call safety checks need their id again", () => {
  it.each(REFUSED)("%s is forwarded byte-for-byte", (_label, extra, reason) => {
    const { body, res } = healAll(extra);
    expect(res.body.equals(Buffer.from(body, "utf8"))).toBe(true);
    expect(res.changes).toEqual([]);
    expect(res.skipped).toMatch(reason);
    expect(res.skipped).not.toMatch(/09:0|x_note|sc_1/);
  });

  it.each([
    ["pending safety checks with id, code and message", computerCall('[{"id":"sc_1","code":"malicious_instructions","message":"m"}]')],
    ["pending safety checks with null code and message", computerCall('[{"id":"sc_1","code":null,"message":null}]')],
    ["no pending safety checks", computerCall("[]")],
    ["acknowledged safety checks with an id", computerOutput('[{"id":"sc_1","code":"c","message":"m"}]')],
    ["acknowledged safety checks given as null", computerOutput("null")],
  ])("control: %s still heals", (_label, extra) => {
    const { res } = healAll(extra);
    expect(res.skipped).toBeUndefined();
    expect(res.changes).toContain("pinned volatile system timestamp to baseline");
    expect(res.changes).toContain("reordered 2 tool definitions by name");
  });
});
