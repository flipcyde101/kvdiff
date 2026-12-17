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

export interface HealOptions {
  /** Sort tool definitions and schema keys deterministically (default: true). */
  sortTools?: boolean;
  /** Auto-inject a stable prompt_cache_key on OpenAI requests when absent. */
  cacheKey?: string;
  /** Pin volatile ISO/clock timestamps in system prompts to the baseline turn when rest of text matches. */
  healTimestamps?: boolean;
  /** Baseline raw JSON body from the previous turn in this conversation thread. */
  baselineBody?: string;
}

const VOLATILE_TS_RE =
  /\b(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?|\d{2}:\d{2}:\d{2}(?:\s*(?:UTC|GMT|Z))?)\b/g;

function pinVolatileTimestampString(prevText: unknown, currText: unknown): string | null {
  if (typeof prevText !== "string" || typeof currText !== "string" || prevText === currText) {
    return null;
  }
  const prevSkeleton = prevText.replace(VOLATILE_TS_RE, "<TS>");
  const currSkeleton = currText.replace(VOLATILE_TS_RE, "<TS>");
  if (prevSkeleton !== currSkeleton || !prevSkeleton.includes("<TS>")) {
    return null;
  }
  return prevText;
}

function pinSystemTimestamps(
  provider: ProviderKind,
  baselineRoot: Record<string, unknown>,
  currRoot: Record<string, unknown>
): boolean {
  let changed = false;

  if (provider === "anthropic") {
    const pinnedStr = pinVolatileTimestampString(baselineRoot.system, currRoot.system);
    if (pinnedStr !== null) {
      currRoot.system = pinnedStr;
      return true;
    }
    if (Array.isArray(baselineRoot.system) && Array.isArray(currRoot.system)) {
      const n = Math.min(baselineRoot.system.length, currRoot.system.length);
      for (let i = 0; i < n; i++) {
        const pb = baselineRoot.system[i];
        const cb = currRoot.system[i];
        if (pb && cb && typeof pb === "object" && typeof cb === "object") {
          const pinned = pinVolatileTimestampString(
            (pb as Record<string, unknown>).text,
            (cb as Record<string, unknown>).text
          );
          if (pinned !== null) {
            (cb as Record<string, unknown>).text = pinned;
            changed = true;
          }
        }
      }
    }
    return changed;
  }

  if (provider === "gemini") {
    const prevKey = "systemInstruction" in baselineRoot ? "systemInstruction" : "system_instruction";
    const currKey = "systemInstruction" in currRoot ? "systemInstruction" : "system_instruction";
    const pSys = baselineRoot[prevKey];
    const cSys = currRoot[currKey];
    if (pSys && cSys && typeof pSys === "object" && typeof cSys === "object") {
      const pParts = (pSys as Record<string, unknown>).parts;
      const cParts = (cSys as Record<string, unknown>).parts;
      if (Array.isArray(pParts) && Array.isArray(cParts)) {
        const n = Math.min(pParts.length, cParts.length);
        for (let i = 0; i < n; i++) {
          const pp = pParts[i];
          const cp = cParts[i];
          if (pp && cp && typeof pp === "object" && typeof cp === "object") {
            const pinned = pinVolatileTimestampString(
              (pp as Record<string, unknown>).text,
              (cp as Record<string, unknown>).text
            );
            if (pinned !== null) {
              (cp as Record<string, unknown>).text = pinned;
              changed = true;
            }
          }
        }
      }
    }
    return changed;
  }

  // OpenAI / local-openai: instructions + leading system/developer messages
  const pinnedInstr = pinVolatileTimestampString(baselineRoot.instructions, currRoot.instructions);
  if (pinnedInstr !== null) {
    currRoot.instructions = pinnedInstr;
    changed = true;
  }
  if (Array.isArray(baselineRoot.messages) && Array.isArray(currRoot.messages)) {
    const n = Math.min(baselineRoot.messages.length, currRoot.messages.length);
    for (let i = 0; i < n; i++) {
      const pm = baselineRoot.messages[i];
      const cm = currRoot.messages[i];
      if (!pm || !cm || typeof pm !== "object" || typeof cm !== "object") break;
      const pRec = pm as Record<string, unknown>;
      const cRec = cm as Record<string, unknown>;
      if ((pRec.role !== "system" && pRec.role !== "developer") || (cRec.role !== "system" && cRec.role !== "developer")) {
        break;
      }
      const pinned = pinVolatileTimestampString(pRec.content, cRec.content);
      if (pinned !== null) {
        cRec.content = pinned;
        changed = true;
      }
    }
  }
  return changed;
}

export function healRequestPayload(
  provider: ProviderKind,
  rawBody: Buffer,
  options?: HealOptions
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
  const shouldSortTools = options?.sortTools !== false;

  if (shouldSortTools && Array.isArray(root.tools) && root.tools.length > 0) {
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

  if (
    options?.cacheKey &&
    provider === "openai" &&
    typeof root.prompt_cache_key !== "string"
  ) {
    root.prompt_cache_key = options.cacheKey;
    changes.push(`injected stable prompt_cache_key (${options.cacheKey})`);
  }

  if (options?.healTimestamps && options.baselineBody) {
    try {
      const baseParsed = JSON.parse(options.baselineBody);
      if (baseParsed && typeof baseParsed === "object" && !Array.isArray(baseParsed)) {
        if (pinSystemTimestamps(provider, baseParsed as Record<string, unknown>, root)) {
          changes.push("pinned volatile system timestamp to baseline");
        }
      }
    } catch {
      // ignore unparseable baseline
    }
  }

  // Always emit compact canonical JSON under --heal when bytes differ (prevents Turn 1 compact vs Turn 2 pretty mismatch)
  if (!shouldSortTools && changes.length === 0) {
    return { body: rawBody, changes: [] };
  }

  const serialized = Buffer.from(JSON.stringify(root), "utf8");
  if (!serialized.equals(rawBody)) {
    if (changes.length === 0) {
      changes.push("normalized JSON whitespace for deterministic prefix");
    }
    return { body: serialized, changes };
  }

  return { body: rawBody, changes: [] };
}
