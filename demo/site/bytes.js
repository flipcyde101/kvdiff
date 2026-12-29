// Minimal UTF-8 interface for the byte operations used by these three CLI modules.
// Uint8Array.subarray preserves the subclass, so offsets stay byte-based.
const encode = new TextEncoder();
const decode = new TextDecoder("utf-8", {ignoreBOM:true});
export class Bytes extends Uint8Array {
  static from(s) { return new Bytes(typeof s === "string" ? encode.encode(s) : s); }
  static concat(parts) {
    const out = new Bytes(parts.reduce((n, p) => n + p.length, 0));
    let offset = 0;
    for (const p of parts) { out.set(p, offset); offset += p.length; }
    return out;
  }
  toString(_, start = 0, end = this.length) { return decode.decode(this.subarray(start, end)); }
  equals(other) { return this.length === other.length && this.every((b,i) => b === other[i]); }
}
export { Bytes as Buffer };
