import { describe, expect, it } from "vitest";
import { findSectionBreak } from "../src/diff/sections.js";
import { extractConversationFingerprint } from "../src/diff/thread.js";
import { detectCompaction } from "../src/diff/compaction.js";

/*
 * Neon round 6 V20 (U14 residual): (1) a Gemini system instruction removed under its camelCase
 * spelling was reported at `$.system_instruction`, a member neither request had; (2) `null` and an
 * omitted instruction (both "no instruction" in the API's JSON mapping) differed in the fingerprint
 * and the section diff, while the compaction check treated them as the same.
 */

const t = { role: "user", parts: [{ text: "Fix login." }] };
const buf = (o: object) => Buffer.from(JSON.stringify(o));
const sysHash = (o: object) => extractConversationFingerprint("gemini", buf(o)).systemHash;

describe("V20: Gemini system instruction spellings and absence", () => {
  it("a removed camelCase instruction is reported where it was", () => {
    const brk = findSectionBreak("gemini", buf({ systemInstruction: { parts: [{ text: "Be brief." }] }, contents: [t] }), buf({ contents: [t] }));
    expect(brk?.section).toBe("system");
    expect(brk?.jsonPath).toBe("$.systemInstruction");
  });

  it("null and omitted are the same: no system change, one fingerprint", () => {
    for (const nul of [{ systemInstruction: null }, { system_instruction: null }]) {
      expect(findSectionBreak("gemini", buf({ ...nul, contents: [t] }), buf({ contents: [t] }))?.section).not.toBe("system");
      expect(sysHash({ ...nul, contents: [t] })).toBe(sysHash({ contents: [t] }));
    }
    const turns = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `step ${i}` }] }));
    const snap = { role: "user", parts: [{ text: "<state_snapshot>done</state_snapshot>" }] };
    expect(detectCompaction("gemini", { systemInstruction: null, contents: [t, ...turns] }, { contents: [snap] })?.gaps).not.toContain("context_changed");
  });

  it("control: a changed or added instruction is a system change under the spelling used", () => {
    const a = { system_instruction: { parts: [{ text: "A" }] }, contents: [t] };
    const b = { system_instruction: { parts: [{ text: "B" }] }, contents: [t] };
    expect(findSectionBreak("gemini", buf(a), buf(b))).toMatchObject({ section: "system" });
    expect(findSectionBreak("gemini", buf(a), buf(b))?.jsonPath).toMatch(/^\$\.system_instruction/);
    expect(findSectionBreak("gemini", buf({ contents: [t] }), buf(a))?.jsonPath).toMatch(/^\$\.system_instruction/);
    expect(sysHash(a)).not.toBe(sysHash(b));
  });
});
