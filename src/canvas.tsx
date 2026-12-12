import { memo } from "react";
import { BaseEdge, EdgeLabelRenderer, Handle, Position, getBezierPath, useReactFlow, type Edge, type EdgeProps, type Node, type NodeProps } from "@xyflow/react";
import { SERVICE_META, type ServiceNode } from "./model";
import { nodeSummary, type NodeView } from "./view";
import { NODE_W } from "./layout";
import { iconSvgInner } from "./icons";

export type ServiceData = { node: ServiceNode; view?: NodeView; active: boolean; isDlq: boolean; injectTarget: boolean };
export type ServiceRFNode = Node<ServiceData, "service">;
export type FlowData = { label: string; count: number; hot: boolean };
export type FlowRFEdge = Edge<FlowData, "flow">;

export function ServiceIcon({ type, size = 30 }: { type: ServiceNode["type"]; size?: number }) {
  const m = SERVICE_META[type];
  return (
    <span className="dr-icon" style={{ background: m.color, width: size, height: size }} title={m.label}>
      {/* Static, built-in markup from icons.ts (no user input). */}
      <svg width={size * 0.72} height={size * 0.72} viewBox="0 0 24 24" aria-hidden="true" dangerouslySetInnerHTML={{ __html: iconSvgInner(type) }} />
    </span>
  );
}

export const ServiceNodeView = memo(function ServiceNodeView({ data, selected }: NodeProps<ServiceRFNode>) {
  const { node, view, active, isDlq, injectTarget } = data;
  const summary = nodeSummary(node.type, view);
  const running = node.type === "lambda" && view ? [...view.invocations.values()].some((i) => i.status === "running") : false;
  return (
    <div className={`dr-node ${selected ? "selected" : ""} ${active ? "active" : ""} ${running ? "running" : ""}`} style={{ width: NODE_W }}>
      <Handle type="target" position={Position.Left} />
      <div className="dr-node-head">
        <ServiceIcon type={node.type} />
        <div className="dr-node-title">
          <div className="dr-node-name">{node.name}</div>
          <div className="dr-node-type">
            {SERVICE_META[node.type].label}
            {isDlq ? " · DLQ" : ""}
          </div>
        </div>
        {injectTarget ? (
          <span className="dr-inject-badge" title="Test input goes here">
            input
          </span>
        ) : null}
      </div>
      <div className={`dr-node-stat ${summary?.tone ?? ""}`}>{summary ? summary.text : <span className="dr-muted">idle</span>}</div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
});

export const FlowEdgeView = memo(function FlowEdgeView(props: EdgeProps<FlowRFEdge>) {
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, selected, markerEnd } = props;
  const flow = useReactFlow();
  const backward = targetX < sourceX + 20;
  let path: string, labelX: number, labelY: number;
  if (backward) {
    const dip = Math.max(sourceY, targetY) + 90;
    path = `M ${sourceX} ${sourceY} C ${sourceX + 90} ${dip}, ${targetX - 90} ${dip}, ${targetX} ${targetY}`;
    labelX = (sourceX + targetX) / 2;
    labelY = dip - 22;
  } else {
    [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  }
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} className={`dr-edge ${data?.hot ? "hot" : data?.count ? "used" : ""} ${selected ? "selected" : ""}`} />
      {data?.hot ? (
        <circle r={5} className="dr-packet">
          <animateMotion dur="0.55s" repeatCount="indefinite" path={path} />
        </circle>
      ) : null}
      <EdgeLabelRenderer>
        <div className={`dr-edge-label ${data?.hot ? "hot" : ""} ${selected ? "selected" : ""}`} style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}>
          <span>{data?.label}</span>
          {data?.count ? <span className="dr-count">×{data.count}</span> : null}
          {selected ? (
            <button className="dr-edge-del nodrag nopan" title="Delete this connection (or press Delete)" aria-label="Delete connection" onClick={() => void flow.deleteElements({ edges: [{ id }] })}>
              ×
            </button>
          ) : null}
        </div>
      </EdgeLabelRenderer>
    </>
  );
});
