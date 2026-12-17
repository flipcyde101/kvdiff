import type { ProviderKind } from "../types.js";

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareCanonicalKey(a: string, b: string): number {
  if (a === b) return 0;
  if (a === "name") return -1;
  if (b === "name") return 1;
  return a < b ? -1 : 1;
}

function defineSafeProp(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function sortObjectKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    // NEVER reorder arrays (preserves enum[], required[], anyOf[], etc.)
    return value.map(sortObjectKeysDeep);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort(compareCanonicalKey)) {
      defineSafeProp(sorted, key, sortObjectKeysDeep(record[key]));
    }
    return sorted;
  }
  return value;
}

function cloneWithoutKey(record: Record<string, unknown>, omitKey: string): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    if (key === omitKey) continue;
    defineSafeProp(copy, key, record[key]);
  }
  return copy;
}

function canonicalizeAnthropicTools(toolsArr: unknown[]): unknown[] {
  // Partition tools at every cache_control boundary so mid-list breakpoints stay in place
  // while tools within each cache segment sort deterministically. When only the last tool
  // carries cache_control (the common case), the entire list is one segment and the
  // breakpoint stays on the final sorted tool.
  const segments: Array<{ items: unknown[]; cacheControl: unknown }> = [];
  let current: unknown[] = [];

  for (const tool of toolsArr) {
    if (
      tool &&
      typeof tool === "object" &&
      !Array.isArray(tool) &&
      Object.prototype.hasOwnProperty.call(tool, "cache_control")
    ) {
      const rec = tool as Record<string, unknown>;
      current.push(cloneWithoutKey(rec, "cache_control"));
      segments.push({ items: current, cacheControl: rec.cache_control });
      current = [];
    } else {
      current.push(tool);
    }
  }
  if (current.length > 0) {
    segments.push({ items: current, cacheControl: undefined });
  }

  const out: unknown[] = [];
  for (const seg of segments) {
    const sortedSeg = seg.items
      .map(sortObjectKeysDeep)
      .sort((a, b) => compareCodeUnit(getToolSortKey(a), getToolSortKey(b)));

    if (seg.cacheControl !== undefined && sortedSeg.length > 0) {
      const lastIdx = sortedSeg.length - 1;
      const lastTool = sortedSeg[lastIdx];
      if (lastTool && typeof lastTool === "object" && !Array.isArray(lastTool)) {
        const withBp: Record<string, unknown> = {};
        for (const key of Object.keys(lastTool as Record<string, unknown>)) {
          defineSafeProp(withBp, key, (lastTool as Record<string, unknown>)[key]);
        }
        defineSafeProp(withBp, "cache_control", seg.cacheControl);
        sortedSeg[lastIdx] = sortObjectKeysDeep(withBp);
      }
    }
    out.push(...sortedSeg);
  }

  return out;
}

function getToolSortKey(tool: unknown): string {
  if (!tool || typeof tool !== "object") return "";
  const rec = tool as Record<string, unknown>;
  if (typeof rec.name === "string") return rec.name;
  if (
    rec.function &&
    typeof rec.function === "object" &&
    typeof (rec.function as Record<string, unknown>).name === "string"
  ) {
    return (rec.function as Record<string, unknown>).name as string;
  }
  return "";
}

export function healRequestPayload(
  provider: ProviderKind,
  rawBody: Buffer
): { body: Buffer; changes: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return { body: rawBody, changes: [] };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { body: rawBody, changes: [] };
  }

  const root = parsed as Record<string, unknown>;
  const changes: string[] = [];

  if (Array.isArray(root.tools) && root.tools.length > 0) {
    const toolsArr = root.tools;
    if (provider === "gemini") {
      const beforeTools = JSON.stringify(toolsArr);
      let declCount = 0;
      root.tools = toolsArr.map((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
        const src = entry as Record<string, unknown>;
        const block: Record<string, unknown> = {};
        for (const key of Object.keys(src)) {
          defineSafeProp(block, key, src[key]);
        }
        for (const declKey of ["functionDeclarations", "function_declarations"] as const) {
          if (Array.isArray(block[declKey])) {
            const canonicalDecls = [...(block[declKey] as unknown[])]
              .map(sortObjectKeysDeep)
              .sort((a, b) => compareCodeUnit(getToolSortKey(a), getToolSortKey(b)));
            declCount += canonicalDecls.length;
            defineSafeProp(block, declKey, canonicalDecls);
          }
        }
        return sortObjectKeysDeep(block);
      });
      if (JSON.stringify(root.tools) !== beforeTools) {
        changes.push(`canonicalized ${declCount || toolsArr.length} Gemini tool definitions`);
      }
    } else {
      const beforeTools = JSON.stringify(toolsArr);
      const canonicalTools =
        provider === "anthropic"
          ? canonicalizeAnthropicTools(toolsArr)
          : toolsArr
              .map(sortObjectKeysDeep)
              .sort((a, b) => compareCodeUnit(getToolSortKey(a), getToolSortKey(b)));

      root.tools = canonicalTools;
      if (JSON.stringify(canonicalTools) !== beforeTools) {
        changes.push(`canonicalized ${canonicalTools.length} tools and schema keys`);
      }
    }
  }

  // Always emit compact canonical JSON under --heal when bytes differ (prevents Turn 1 compact vs Turn 2 pretty mismatch)
  const serialized = Buffer.from(JSON.stringify(root), "utf8");
  if (!serialized.equals(rawBody)) {
    if (changes.length === 0) {
      changes.push("normalized JSON whitespace for deterministic prefix");
    }
    return { body: serialized, changes };
  }

  return { body: rawBody, changes: [] };
}
