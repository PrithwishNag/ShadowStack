import type { Architecture, Chaos, CustomTest, Injection } from "./model";
import { SERVICE_TYPES } from "./model";

export interface Shared {
  v: 1;
  arch: Architecture;
  injection: Injection;
  chaos: Chaos;
  tests?: CustomTest[];
}

const toB64Url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64Url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Blob([bytes as BlobPart]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

/** The whole architecture travels in the URL fragment, which is never sent to any server. */
export async function encodeShare(s: Shared): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify(s));
  return toB64Url(await pipe(json, new CompressionStream("deflate-raw")));
}

export async function decodeShare(fragment: string): Promise<Shared | null> {
  try {
    const bytes = await pipe(fromB64Url(fragment), new DecompressionStream("deflate-raw"));
    const data = JSON.parse(new TextDecoder().decode(bytes));
    return isShared(data) ? data : null;
  } catch {
    return null;
  }
}

export function isShared(d: unknown): d is Shared {
  const s = d as Shared;
  return (
    !!s &&
    s.v === 1 &&
    Array.isArray(s.arch?.nodes) &&
    Array.isArray(s.arch?.edges) &&
    s.arch.nodes.every((n) => typeof n.id === "string" && typeof n.name === "string" && (SERVICE_TYPES as readonly string[]).includes(n.type) && typeof n.config === "object") &&
    s.arch.edges.every((e) => typeof e.id === "string" && typeof e.source === "string" && typeof e.target === "string") &&
    typeof s.injection?.nodeId === "string" &&
    typeof s.injection?.payload === "string" &&
    typeof s.chaos?.seed === "number" &&
    (s.tests === undefined || (Array.isArray(s.tests) && s.tests.every((t) => typeof t?.id === "string" && typeof t.title === "string" && Array.isArray(t.checks))))
  );
}
