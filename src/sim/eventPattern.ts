/**
 * A practical subset of EventBridge event patterns: exact values (in arrays),
 * nested objects, prefix, suffix, anything-but, numeric, exists and
 * equals-ignore-case. An empty pattern matches every event.
 */
export function matchesPattern(pattern: unknown, event: unknown): boolean {
  if (!pattern || typeof pattern !== "object" || Array.isArray(pattern)) return false;
  for (const [key, cond] of Object.entries(pattern as Record<string, unknown>)) {
    const value = event && typeof event === "object" ? (event as Record<string, unknown>)[key] : undefined;
    if (Array.isArray(cond)) {
      if (!cond.some((c) => matchOne(c, value))) return false;
    } else if (cond && typeof cond === "object") {
      if (!value || typeof value !== "object" || !matchesPattern(cond, value)) return false;
    } else return false; // EventBridge requires arrays at the leaves
  }
  return true;
}

function matchOne(cond: unknown, value: unknown): boolean {
  if (cond && typeof cond === "object" && !Array.isArray(cond)) {
    const c = cond as Record<string, unknown>;
    if ("exists" in c) return c.exists ? value !== undefined : value === undefined;
  }
  if (Array.isArray(value)) return value.some((v) => matchOne(cond, v));
  if (cond === null || typeof cond !== "object") return value === cond;
  const c = cond as Record<string, unknown>;
  if (typeof c.prefix === "string") return typeof value === "string" && value.startsWith(c.prefix);
  if (typeof c.suffix === "string") return typeof value === "string" && value.endsWith(c.suffix);
  if (typeof c["equals-ignore-case"] === "string") return typeof value === "string" && value.toLowerCase() === (c["equals-ignore-case"] as string).toLowerCase();
  if ("anything-but" in c) {
    const ab = c["anything-but"];
    if (Array.isArray(ab)) return value !== undefined && !ab.includes(value);
    if (ab && typeof ab === "object" && typeof (ab as { prefix?: string }).prefix === "string") return typeof value === "string" && !value.startsWith((ab as { prefix: string }).prefix);
    return value !== undefined && value !== ab;
  }
  if (Array.isArray(c.numeric)) {
    if (typeof value !== "number") return false;
    const n = c.numeric as unknown[];
    for (let i = 0; i + 1 < n.length; i += 2) {
      const op = n[i];
      const x = Number(n[i + 1]);
      const ok = op === ">" ? value > x : op === ">=" ? value >= x : op === "<" ? value < x : op === "<=" ? value <= x : op === "=" ? value === x : false;
      if (!ok) return false;
    }
    return true;
  }
  return false;
}

/** Returns an error message, or null if the pattern is valid JSON of the right shape. */
export function patternError(text: string): string | null {
  try {
    const p = JSON.parse(text || "{}");
    if (!p || typeof p !== "object" || Array.isArray(p)) return "A pattern must be a JSON object, e.g. { \"detail-type\": [\"OrderPlaced\"] }";
    return null;
  } catch (err) {
    return `Invalid JSON: ${(err as Error).message}`;
  }
}
