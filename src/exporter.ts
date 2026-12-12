import { GIFEncoder, applyPalette, quantize } from "gifenc";
import { SERVICE_META, connectionKind, connectionLabel, type Architecture } from "./model";
import type { SimEvent } from "./sim/events";
import { nodeSummary, reduce, type RunView } from "./view";
import { NODE_W } from "./layout";
import { iconSvgInner } from "./icons";
import { logoSvg } from "./Logo";

/**
 * Renders the diagram (optionally mid-replay) as a standalone SVG, and turns a
 * replay into an animated GIF for docs, wikis and posts. Everything happens in
 * the browser; nothing is uploaded.
 */

const PALETTES = {
  dark: { bg: "#0b0d13", panel: "#11141c", panel2: "#171b26", line: "#252a3a", text: "#e7e9f1", muted: "#8a90a7", accent: "#7c8cff", hot: "#ffb547", ok: "#45d19a", warn: "#ffb547", err: "#ff6b81", edge: "#4a4f63", soft: "#c9cde0" },
  light: { bg: "#f4f5f8", panel: "#ffffff", panel2: "#f0f2f7", line: "#d9dce6", text: "#1b1f2b", muted: "#646b82", accent: "#4b5fe0", hot: "#d9820a", ok: "#138a5e", warn: "#b26a00", err: "#d0334d", edge: "#a4aabb", soft: "#3a4054" },
};
export type ExportTheme = keyof typeof PALETTES;
/** The palette of the export in progress (set by diagramSvg / replayGif). */
let C: (typeof PALETTES)["dark"] = PALETTES.dark;
const FONT = "Inter, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif";
const NH = 80; // drawn node height
const PAD = 40;
const HEAD = 64;
const FOOT = 44;
const PACKET_MS = 450; // how long a packet takes to cross an edge in the replay

type Pt = { x: number; y: number };
interface EdgeGeo {
  id: string;
  d: string;
  label: Pt;
  at: (t: number) => Pt;
  text: string;
}
interface Geometry {
  width: number;
  height: number;
  nodes: Map<string, Pt>;
  edges: EdgeGeo[];
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const trunc = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function cubic(p0: Pt, p1: Pt, p2: Pt, p3: Pt) {
  return (t: number): Pt => {
    const u = 1 - t;
    return {
      x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
      y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
    };
  };
}

function geometry(arch: Architecture): Geometry {
  const xs = arch.nodes.map((n) => n.position?.x ?? 0);
  const ys = arch.nodes.map((n) => n.position?.y ?? 0);
  const minX = Math.min(...xs, 0);
  const minY = Math.min(...ys, 0);
  const maxX = Math.max(...xs, 0) + NODE_W;
  const maxY = Math.max(...ys, 0) + NH;
  const nodes = new Map(arch.nodes.map((n) => [n.id, { x: (n.position?.x ?? 0) - minX + PAD, y: (n.position?.y ?? 0) - minY + PAD + HEAD }]));
  const byId = new Map(arch.nodes.map((n) => [n.id, n]));
  let extraBottom = 0;
  const edges: EdgeGeo[] = [];
  for (const e of arch.edges) {
    const a = nodes.get(e.source);
    const b = nodes.get(e.target);
    const sa = byId.get(e.source);
    const sb = byId.get(e.target);
    if (!a || !b || !sa || !sb) continue;
    const s = { x: a.x + NODE_W, y: a.y + NH / 2 };
    const t = { x: b.x, y: b.y + NH / 2 };
    let c1: Pt, c2: Pt;
    if (t.x < s.x + 20) {
      const dip = Math.max(s.y, t.y) + 90;
      extraBottom = Math.max(extraBottom, dip - (maxY - minY + PAD + HEAD) + 20);
      c1 = { x: s.x + 90, y: dip };
      c2 = { x: t.x - 90, y: dip };
    } else {
      const off = 0.5 * (t.x - s.x);
      c1 = { x: s.x + off, y: s.y };
      c2 = { x: t.x - off, y: t.y };
    }
    const at = cubic(s, c1, c2, t);
    const kind = connectionKind(sa.type, sb.type);
    edges.push({ id: e.id, d: `M ${s.x} ${s.y} C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${t.x} ${t.y}`, label: at(0.5), at, text: kind ? connectionLabel(sa.type, sb.type) : "?" });
  }
  return { width: Math.ceil(maxX - minX + PAD * 2), height: Math.ceil(maxY - minY + PAD * 2 + HEAD + FOOT + Math.max(0, extraBottom)), nodes, edges };
}

export interface FrameOptions {
  view: RunView;
  /** Edge id -> packet positions along the edge (0..1). */
  packets?: Map<string, number[]>;
  /** Nodes to highlight as active. */
  active?: Set<string>;
  caption?: string;
}

function frameSvg(arch: Architecture, g: Geometry, o: FrameOptions): string {
  const { view } = o;
  const dlqIds = new Set(arch.edges.filter((e) => arch.nodes.find((n) => n.id === e.source)?.type === "sqs" && arch.nodes.find((n) => n.id === e.target)?.type === "sqs").map((e) => e.target));
  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${g.width}" height="${g.height}" viewBox="0 0 ${g.width} ${g.height}" font-family="${esc(FONT)}">`,
    `<defs>${[C.edge, C.accent, C.hot].map((c, i) => `<marker id="m${i}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" fill="${c}"/></marker>`).join("")}</defs>`,
    `<rect width="100%" height="100%" fill="${C.bg}"/>`,
    `<text x="${PAD}" y="38" fill="${C.text}" font-size="20" font-weight="800">${esc(trunc(arch.name, 60))}</text>`,
    `<text x="${g.width - PAD}" y="38" fill="${C.muted}" font-size="14" text-anchor="end">${esc(o.caption ?? "")}</text>`,
    arch.description ? `<text x="${PAD}" y="60" fill="${C.muted}" font-size="13">${esc(trunc(arch.description.replace(/\s+/g, " "), Math.max(40, Math.floor((g.width - PAD * 2) / 6.8))))}</text>` : "",
  );

  for (const e of g.edges) {
    const ev = view.edges[e.id];
    const hot = (o.packets?.get(e.id)?.length ?? 0) > 0;
    const color = hot ? C.hot : ev ? C.accent : C.edge;
    parts.push(`<path d="${e.d}" fill="none" stroke="${color}" stroke-width="${hot ? 3 : 2}" marker-end="url(#m${hot ? 2 : ev ? 1 : 0})"/>`);
  }
  for (const e of g.edges) {
    const ev = view.edges[e.id];
    const label = ev?.count ? `${e.text} ×${ev.count}` : e.text;
    const w = label.length * 6.4 + 16;
    parts.push(
      `<rect x="${e.label.x - w / 2}" y="${e.label.y - 10}" width="${w}" height="20" rx="10" fill="${C.panel2}" stroke="${C.line}"/>`,
      `<text x="${e.label.x}" y="${e.label.y + 4}" fill="${ev?.count ? C.accent : C.muted}" font-size="11" font-weight="600" text-anchor="middle">${esc(label)}</text>`,
    );
  }

  for (const n of arch.nodes) {
    const p = g.nodes.get(n.id)!;
    const meta = SERVICE_META[n.type];
    const active = o.active?.has(n.id);
    const sum = nodeSummary(n.type, view.nodes[n.id]);
    const tone = sum?.tone === "error" ? C.err : sum?.tone === "warn" ? C.warn : sum?.tone === "ok" ? C.ok : C.soft;
    parts.push(
      active ? `<rect x="${p.x - 4}" y="${p.y - 4}" width="${NODE_W + 8}" height="${NH + 8}" rx="15" fill="none" stroke="${C.hot}" stroke-opacity="0.35" stroke-width="5"/>` : "",
      `<rect x="${p.x}" y="${p.y}" width="${NODE_W}" height="${NH}" rx="12" fill="${C.panel}" stroke="${active ? C.hot : C.line}" stroke-width="1.5"/>`,
      `<rect x="${p.x + 12}" y="${p.y + 11}" width="30" height="30" rx="7" fill="${meta.color}"/>`,
      `<g transform="translate(${p.x + 15} ${p.y + 14}) scale(1)">${iconSvgInner(n.type)}</g>`,
      `<text x="${p.x + 52}" y="${p.y + 24}" fill="${C.text}" font-size="13.5" font-weight="700">${esc(trunc(n.name, 22))}</text>`,
      `<text x="${p.x + 52}" y="${p.y + 40}" fill="${C.muted}" font-size="11">${esc(meta.label + (dlqIds.has(n.id) ? " · DLQ" : ""))}</text>`,
      `<text x="${p.x + 12}" y="${p.y + 66}" fill="${sum ? tone : C.muted}" font-size="12">${esc(trunc(sum?.text ?? "idle", 34))}</text>`,
    );
  }

  for (const [id, ps] of o.packets ?? []) {
    const e = g.edges.find((x) => x.id === id);
    if (!e) continue;
    for (const t of ps) {
      const pt = e.at(Math.min(1, Math.max(0, t)));
      parts.push(`<circle cx="${pt.x}" cy="${pt.y}" r="9" fill="${C.hot}" fill-opacity="0.25"/><circle cx="${pt.x}" cy="${pt.y}" r="5" fill="${C.hot}"/>`);
    }
  }

  const s = view.stats;
  const footer = s
    ? `${s.invocations} invocations · ${s.failures} failures · ${s.dlq} to DLQ · ${s.dropped} lost · ${s.duplicates} duplicates · ${s.s3Writes} S3 writes · ${s.ddbWrites} DynamoDB writes`
    : "";
  parts.push(
    `<text x="${PAD}" y="${g.height - 18}" fill="${C.muted}" font-size="12.5">${esc(footer)}</text>`,
    `<text x="${g.width - PAD}" y="${g.height - 18}" fill="${C.muted}" font-size="12.5" text-anchor="end">ShadowStack · simulated, not real AWS</text>`,
    `<g transform="translate(${g.width - PAD - 246} ${g.height - 33}) scale(0.4)">${logoSvg(C.accent, C.hot, C.bg)}</g>`,
    `</svg>`,
  );
  return parts.join("");
}

/** The final (or empty) state of the diagram as a standalone SVG. */
export function diagramSvg(arch: Architecture, events: SimEvent[], theme: ExportTheme = "dark"): string {
  C = PALETTES[theme];
  const names = Object.fromEntries(arch.nodes.map((n) => [n.id, n.name]));
  const view = reduce(events, events.length, names);
  const end = events.at(-1);
  return frameSvg(arch, geometry(arch), { view, caption: end ? `after ${(end.t / 1000).toFixed(1)} s simulated` : "" });
}

// ---- GIF ---------------------------------------------------------------------------

/** Playback time (ms) at which each event appears, using the app's compressed pacing. */
function pacing(events: SimEvent[], speed: number): number[] {
  const at: number[] = [];
  let pt = 0;
  for (let i = 0; i < events.length; i++) {
    if (i > 0 && events[i].t !== events[i - 1].t) pt += Math.min(700, (events[i].t - events[i - 1].t) / speed);
    at.push(pt);
  }
  return at;
}

function svgToImage(svg: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Couldn't render the diagram"));
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  });
}

export interface GifOptions {
  fps?: number;
  maxSeconds?: number;
  maxWidth?: number;
  theme?: ExportTheme;
  onProgress?: (fraction: number) => void;
}

export async function replayGif(arch: Architecture, events: SimEvent[], opts: GifOptions = {}): Promise<Blob> {
  C = PALETTES[opts.theme ?? "dark"];
  const fps = opts.fps ?? 12;
  const maxSeconds = opts.maxSeconds ?? 30;
  const g = geometry(arch);
  const scale = Math.min(1, (opts.maxWidth ?? 1800) / g.width);
  const W = Math.round(g.width * scale);
  const H = Math.round(g.height * scale);
  const names = Object.fromEntries(arch.nodes.map((n) => [n.id, n.name]));

  let speed = 1;
  let at = pacing(events, speed);
  for (const s of [2, 3, 5, 10, 20, 50]) {
    if ((at.at(-1) ?? 0) <= maxSeconds * 1000) break;
    speed = s;
    at = pacing(events, speed);
  }
  const total = (at.at(-1) ?? 0) + PACKET_MS;
  const flows = events.map((e, i) => ({ e, pt: at[i] })).filter((x) => x.e.type === "flow") as { e: Extract<SimEvent, { type: "flow" }>; pt: number }[];

  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const draw = async (svg: string) => {
    const img = await svgToImage(svg);
    ctx.fillStyle = C.bg;
    ctx.fillRect(0, 0, W, H);
    ctx.drawImage(img, 0, 0, W, H);
    return ctx.getImageData(0, 0, W, H).data;
  };
  const frameAt = (ft: number, final = false) => {
    let idx = 0;
    while (idx < events.length && at[idx] <= ft) idx++;
    if (final) idx = events.length;
    const view = reduce(events, idx, names);
    const packets = new Map<string, number[]>();
    const active = new Set<string>();
    if (!final) {
      for (const f of flows) {
        const p = (ft - f.pt) / PACKET_MS;
        if (p < 0 || p > 1) continue;
        packets.set(f.e.edgeId, [...(packets.get(f.e.edgeId) ?? []), p]);
      }
      for (const [id, nv] of Object.entries(view.nodes)) if (view.t - nv.lastActiveT <= 260 && idx > 0) active.add(id);
    }
    const caption = `t = ${(view.t / 1000).toFixed(2)} s simulated${speed > 1 && !final ? ` · ${speed}× replay` : ""}`;
    return frameSvg(arch, g, { view, packets, active, caption });
  };

  // One shared palette (from a busy mid-run frame plus the final frame) keeps colours stable.
  const finalSvg = frameAt(total, true);
  const finalPx = await draw(finalSvg);
  const midPx = await draw(frameAt(total / 2));
  const both = new Uint8ClampedArray(finalPx.length + midPx.length);
  both.set(midPx);
  both.set(finalPx, midPx.length);
  const palette = quantize(both, 256);

  const gif = GIFEncoder();
  const step = 1000 / fps;
  let pending: { index: Uint8Array; delay: number } | null = null;
  let lastSvg = "";
  const flush = () => {
    if (pending) gif.writeFrame(pending.index, W, H, { palette, delay: Math.round(pending.delay) });
    pending = null;
  };
  const frames = Math.ceil(total / step);
  for (let k = 0; k <= frames; k++) {
    const svg = frameAt(k * step);
    if (svg === lastSvg && pending) {
      pending.delay += step; // identical frame: extend the previous one
    } else {
      flush();
      pending = { index: applyPalette(await draw(svg), palette), delay: step };
      lastSvg = svg;
    }
    if (k % 8 === 0) {
      opts.onProgress?.(k / frames);
      await new Promise((r) => setTimeout(r));
    }
  }
  flush();
  gif.writeFrame(applyPalette(finalPx, palette), W, H, { palette, delay: 3000 }); // hold the result
  gif.finish();
  opts.onProgress?.(1);
  return new Blob([gif.bytes() as BlobPart], { type: "image/gif" });
}
