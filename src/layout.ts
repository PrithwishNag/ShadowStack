import dagre from "@dagrejs/dagre";
import type { Architecture } from "./model";

export const NODE_W = 230;
export const NODE_H = 96;

/** Left-to-right auto layout. Cycles (e.g. a Lambda that reads the bucket that triggers it) are handled by dagre. */
export function autoLayout(graph: Architecture): Architecture {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 60, ranksep: 110, marginx: 20, marginy: 20 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of graph.nodes) g.setNode(n.id, { width: NODE_W, height: NODE_H });
  for (const e of graph.edges) g.setEdge(e.source, e.target);
  dagre.layout(g);
  return {
    ...graph,
    nodes: graph.nodes.map((n) => {
      const p = g.node(n.id);
      return { ...n, position: { x: p.x - NODE_W / 2, y: p.y - NODE_H / 2 } };
    }),
  };
}
