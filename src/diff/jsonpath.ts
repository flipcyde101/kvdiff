type Frame =
  | { kind: "object"; expect: "key" | "colon" | "value" | "comma"; currentKey: string | null }
  | { kind: "array"; expect: "value" | "comma"; index: number };

const BYTE_SPACE = 0x20;
const BYTE_TAB = 0x09;
const BYTE_LF = 0x0a;
const BYTE_CR = 0x0d;
const BYTE_QUOTE = 0x22;
const BYTE_BACKSLASH = 0x5c;
const BYTE_LBRACE = 0x7b;
const BYTE_RBRACE = 0x7d;
const BYTE_LBRACKET = 0x5b;
const BYTE_RBRACKET = 0x5d;
const BYTE_COLON = 0x3a;
const BYTE_COMMA = 0x2c;

function isWhitespace(b: number): boolean {
  return b === BYTE_SPACE || b === BYTE_TAB || b === BYTE_LF || b === BYTE_CR;
}

/**
 * Nesting beyond which a request body is not walked as JSON (N22). V8 parses JSON of any depth, but
 * recursion over the parsed value, JSON.stringify included, overflows the stack at a few thousand
 * levels. No real request comes near this bound; one beyond it is handled like a body that is not
 * JSON: fingerprinted by its first bytes and compared byte by byte.
 */
export const MAX_JSON_DEPTH = 256;

/**
 * A Gemini request's system instruction, read under both spellings (Neon U14). Which one the
 * provider reads when a body carries both is not said, so a null or empty one never hides the
 * other: with values under both, both are returned (camelCase first); with one, that one; with
 * neither, undefined. JSON null is no instruction, as omitting it is (the API's proto3 JSON mapping
 * reads null as unset), so the fingerprint, the section diff and the compaction check agree (Neon V20).
 */
export function geminiSystemInstruction(obj: Record<string, unknown>): unknown {
  const camel = obj.systemInstruction;
  const snake = obj.system_instruction;
  const has = (v: unknown) => v !== undefined && v !== null;
  if (has(camel) && has(snake)) return [camel, snake];
  if (has(camel) || has(snake)) return has(camel) ? camel : snake;
  return undefined;
}

/**
 * The members geminiSystemInstruction() reads: both spellings when both hold a value, else the one
 * that does. With neither, an empty list (no instruction to compare).
 */
export function geminiSystemKeys(obj: Record<string, unknown>): string[] {
  const has = (v: unknown) => v !== undefined && v !== null;
  return ["systemInstruction", "system_instruction"].filter((k) => has(obj[k]));
}

/**
 * The parsed JSON value nests arrays and objects more than `limit` deep (a scalar is depth 0, `[]`
 * depth 1). Walked with an explicit stack, so the check itself is safe at any depth.
 */
export function nestsDeeperThan(value: unknown, limit: number = MAX_JSON_DEPTH): boolean {
  if (value === null || typeof value !== "object") return false;
  const containers: object[] = [value];
  const depths: number[] = [1];
  while (containers.length > 0) {
    const container = containers.pop()!;
    const depth = depths.pop()!;
    if (depth > limit) return true;
    for (const child of Array.isArray(container) ? container : Object.values(container)) {
      if (child !== null && typeof child === "object") {
        containers.push(child as object);
        depths.push(depth + 1);
      }
    }
  }
  return false;
}

function formatStack(stack: Frame[]): string {
  let out = "$";
  // A path deeper than any real request (see MAX_JSON_DEPTH) is cut short: it is shown, never parsed.
  const shown = stack.length > MAX_JSON_DEPTH ? stack.slice(0, MAX_JSON_DEPTH) : stack;
  for (const frame of shown) {
    if (frame.kind === "object") {
      if (frame.currentKey !== null) {
        if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(frame.currentKey)) {
          out += `.${frame.currentKey}`;
        } else {
          out += `[${JSON.stringify(frame.currentKey)}]`;
        }
      }
    } else {
      out += `[${frame.index}]`;
    }
  }
  return shown.length < stack.length ? `${out}…` : out;
}

function readJsonString(buf: Buffer, startQuoteIdx: number): { value: string; endIdx: number } {
  let i = startQuoteIdx + 1;
  while (i < buf.length) {
    const b = buf[i];
    if (b === BYTE_BACKSLASH) {
      i += 2;
      continue;
    }
    if (b === BYTE_QUOTE) {
      const raw = buf.subarray(startQuoteIdx, i + 1).toString("utf8");
      try {
        return { value: JSON.parse(raw) as string, endIdx: i };
      } catch {
        return { value: buf.subarray(startQuoteIdx + 1, i).toString("utf8"), endIdx: i };
      }
    }
    i++;
  }
  return { value: buf.subarray(startQuoteIdx + 1).toString("utf8"), endIdx: buf.length - 1 };
}

export function byteOffsetToJsonPath(buf: Buffer, targetByteOffset: number): string | null {
  if (buf.length === 0 || targetByteOffset < 0) return null;
  const clampedTarget = Math.min(targetByteOffset, buf.length - 1);

  const stack: Frame[] = [];
  let i = 0;

  // Skip leading UTF-8 BOM (0xEF 0xBB 0xBF) while preserving original byte offsets
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    i = 3;
  }

  while (i < buf.length) {
    while (i < buf.length && isWhitespace(buf[i])) {
      i++;
    }
    if (i >= buf.length) break;
    // The target was on the whitespace just skipped (every token before it has been passed): it
    // belongs to where the walk stands now, not to whatever the next token turns that into (N32).
    if (i > clampedTarget) return formatStack(stack);

    const b = buf[i];
    const top = stack[stack.length - 1];

    if (b === BYTE_LBRACE) {
      if (i >= clampedTarget) return formatStack(stack);
      stack.push({ kind: "object", expect: "key", currentKey: null });
      i++;
      continue;
    }

    if (b === BYTE_RBRACE) {
      if (i >= clampedTarget) return formatStack(stack);
      stack.pop();
      const parent = stack[stack.length - 1];
      if (parent?.kind === "object" && parent.expect === "value") parent.expect = "comma";
      else if (parent?.kind === "array" && parent.expect === "value") parent.expect = "comma";
      i++;
      continue;
    }

    if (b === BYTE_LBRACKET) {
      if (i >= clampedTarget) return formatStack(stack);
      stack.push({ kind: "array", expect: "value", index: 0 });
      i++;
      continue;
    }

    if (b === BYTE_RBRACKET) {
      if (i >= clampedTarget) return formatStack(stack);
      stack.pop();
      const parent = stack[stack.length - 1];
      if (parent?.kind === "object" && parent.expect === "value") parent.expect = "comma";
      else if (parent?.kind === "array" && parent.expect === "value") parent.expect = "comma";
      i++;
      continue;
    }

    if (b === BYTE_COLON) {
      if (top?.kind === "object") {
        top.expect = "value";
      }
      if (i >= clampedTarget) return formatStack(stack);
      i++;
      continue;
    }

    if (b === BYTE_COMMA) {
      if (top?.kind === "object") {
        top.expect = "key";
        top.currentKey = null;
      } else if (top?.kind === "array") {
        top.index += 1;
        top.expect = "value";
      }
      if (i >= clampedTarget) return formatStack(stack);
      i++;
      continue;
    }

    if (b === BYTE_QUOTE) {
      const { value, endIdx } = readJsonString(buf, i);
      if (top?.kind === "object" && top.expect === "key") {
        top.currentKey = value;
        top.expect = "colon";
        if (clampedTarget >= i && clampedTarget <= endIdx) {
          return formatStack(stack);
        }
      } else {
        if (clampedTarget >= i && clampedTarget <= endIdx) {
          return formatStack(stack);
        }
        if (top?.kind === "object" && top.expect === "value") top.expect = "comma";
        else if (top?.kind === "array" && top.expect === "value") top.expect = "comma";
      }
      i = endIdx + 1;
      continue;
    }

    // Primitive literal (number, true, false, null)
    const primStart = i;
    while (
      i < buf.length &&
      !isWhitespace(buf[i]) &&
      buf[i] !== BYTE_COMMA &&
      buf[i] !== BYTE_RBRACE &&
      buf[i] !== BYTE_RBRACKET
    ) {
      i++;
    }
    const primEnd = i - 1;
    if (clampedTarget >= primStart && clampedTarget <= primEnd) {
      return formatStack(stack);
    }
    if (top?.kind === "object" && top.expect === "value") top.expect = "comma";
    else if (top?.kind === "array" && top.expect === "value") top.expect = "comma";
  }

  return stack.length > 0 ? formatStack(stack) : "$";
}
