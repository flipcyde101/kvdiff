export interface ByteLcpResult {
  byteOffset: number | null;
  prevSnippet: string;
  currSnippet: string;
  prevHighlightOffset: number | null;
  currHighlightOffset: number | null;
}

const CONTEXT_BEFORE = 48;
const CONTEXT_AFTER = 96;

export function sliceUtf8SafeWithOffset(buf: Buffer, center: number): { snippet: string; highlightOffset: number } {
  let start = Math.max(0, center - CONTEXT_BEFORE);
  let end = Math.min(buf.length, center + CONTEXT_AFTER);

  // Advance start past any UTF-8 continuation bytes (10xxxxxx)
  while (start < end && (buf[start] & 0xc0) === 0x80) {
    start++;
  }
  // Pull end back if it splits a multi-byte UTF-8 sequence
  while (end > start && end < buf.length && (buf[end] & 0xc0) === 0x80) {
    end--;
  }

  let pivot = Math.min(Math.max(center, start), end);
  while (pivot > start && pivot < end && (buf[pivot] & 0xc0) === 0x80) {
    pivot--;
  }

  const snippet = buf.subarray(start, end).toString("utf8");
  const highlightOffset = buf.subarray(start, pivot).toString("utf8").length;
  return { snippet, highlightOffset };
}

export function sliceUtf8Safe(buf: Buffer, center: number): string {
  return sliceUtf8SafeWithOffset(buf, center).snippet;
}

export function findByteLcp(prev: Buffer, curr: Buffer): ByteLcpResult {
  const minLen = Math.min(prev.length, curr.length);
  let diffOffset = -1;

  for (let i = 0; i < minLen; i++) {
    if (prev[i] !== curr[i]) {
      diffOffset = i;
      break;
    }
  }

  if (diffOffset === -1) {
    if (prev.length === curr.length) {
      return {
        byteOffset: null,
        prevSnippet: "",
        currSnippet: "",
        prevHighlightOffset: null,
        currHighlightOffset: null,
      };
    }
    diffOffset = minLen;
  }

  const prevSlice = sliceUtf8SafeWithOffset(prev, diffOffset);
  const currSlice = sliceUtf8SafeWithOffset(curr, diffOffset);

  return {
    byteOffset: diffOffset,
    prevSnippet: prevSlice.snippet,
    currSnippet: currSlice.snippet,
    prevHighlightOffset: prevSlice.highlightOffset,
    currHighlightOffset: currSlice.highlightOffset,
  };
}
