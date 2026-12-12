import dagre from "@dagrejs/dagre";
import { connectionKind, type Architecture, type ServiceNode } from "./model";

export const NODE_W = 230;
export const NODE_H = 96;
const GRID = 28; // the canvas background grid

/** Connections that aren't the main data flow pull less on the layout (alarms, sign-in, DLQs). */
const SIDE_KINDS = new Set(["monitor", "alarm", "authorize", "dlq"]);

/**
 * Left-to-right layout: data flows left to right, side services (alarms, DLQs)
 * sit next to what they serve, unconnected services go in a row underneath, and
 * everything snaps to the background grid. Cycles (e.g. a Lambda that reads the
 * bucket that triggers it) are handled by dagre.
 */
export function autoLayout(graph: Architecture): Architecture {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const edges = graph.edges.filter((e) => byId.has(e.source) && byId.has(e.target) && e.source !== e.target);
  const linked = new Set(edges.flatMap((e) => [e.source, e.target]));
  const connected = graph.nodes.filter((n) => linked.has(n.id));
  const loose = graph.nodes.filter((n) => !linked.has(n.id));

  const g = new dagre.graphlib.Graph({ multigraph: true });
  g.setGraph({ rankdir: "LR", nodesep: 48, ranksep: 120, edgesep: 24, marginx: 0, marginy: 0, ranker: "network-simplex" });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of connected) g.setNode(n.id, { width: NODE_W, height: NODE_H });
  for (const e of edges) {
    const kind = connectionKind(byId.get(e.source)!.type, byId.get(e.target)!.type);
    const side = kind !== undefined && SIDE_KINDS.has(kind);
    g.setEdge(e.source, e.target, { weight: side ? 1 : 4, minlen: 1 }, e.id);
  }
  dagre.layout(g);

  const snap = (v: number) => Math.round(v / GRID) * GRID;
  const pos = new Map<string, { x: number; y: number }>();
  for (const n of connected) {
    const p = g.node(n.id);
    pos.set(n.id, { x: snap(p.x - NODE_W / 2), y: snap(p.y - NODE_H / 2) });
  }
  const bottom = connected.length ? Math.max(...connected.map((n) => pos.get(n.id)!.y)) + NODE_H : -GRID * 3;
  const perRow = Math.max(3, Math.ceil(Math.sqrt(loose.length * 2)));
  loose.forEach((n, i) => pos.set(n.id, { x: snap((i % perRow) * (NODE_W + 56)), y: snap(bottom + GRID * 3 + Math.floor(i / perRow) * (NODE_H + 48)) }));

  return { ...graph, nodes: graph.nodes.map((n): ServiceNode => ({ ...n, position: pos.get(n.id)! })) };
}
