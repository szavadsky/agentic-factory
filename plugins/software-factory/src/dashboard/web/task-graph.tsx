/** Dependency graph view using @xyflow/react layout by @dagrejs/dagre. */

import { Empty, Typography } from "antd";
import dagre from "@dagrejs/dagre";
import {
  Background,
  Controls,
  type Edge,
  MarkerType,
  type Node,
  ReactFlow,
} from "@xyflow/react";
import { type CSSProperties, useMemo } from "react";
import type { TaskGraph } from "../view-types.js";

const NODE_WIDTH = 180;
const NODE_HEIGHT = 48;

interface FlowNodeData extends Record<string, unknown> {
  label: string;
  kind: string;
  status?: string;
  statusGroup?: string;
}

function nodeStyle(node: TaskGraph["nodes"][number]): CSSProperties {
  if (node.kind === "milestone") {
    return {
      border: "1px dashed #64748b",
      background: "color-mix(in srgb, #64748b 12%, transparent)",
    };
  }
  if (node.kind === "external") {
    return {
      border: "1px dotted #9a6200",
      background: "color-mix(in srgb, #9a6200 10%, transparent)",
    };
  }
  if (node.statusGroup === "open") {
    return {
      border: "1px solid #9a6200",
      background: "color-mix(in srgb, #9a6200 8%, transparent)",
    };
  }
  if (node.status === "merged" || node.status === "finished") {
    return {
      border: "1px solid #147a4b",
      background: "color-mix(in srgb, #147a4b 8%, transparent)",
    };
  }
  if (node.status === "parked" || node.status === "cancelled") {
    return {
      border: "1px solid #b3261e",
      background: "color-mix(in srgb, #b3261e 8%, transparent)",
    };
  }
  return {};
}

function layoutGraph(graph: TaskGraph): {
  nodes: Node<FlowNodeData>[];
  edges: Edge[];
} {
  const layouter = new dagre.graphlib.Graph();
  layouter.setDefaultEdgeLabel(() => ({}));
  layouter.setGraph({ rankdir: "LR", nodesep: 30, ranksep: 90 });
  for (const node of graph.nodes) {
    layouter.setNode(node.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  }
  for (const edge of graph.edges) {
    layouter.setEdge(edge.from, edge.to);
  }
  dagre.layout(layouter);
  const nodes: Node<FlowNodeData>[] = graph.nodes.map((node) => {
    const laid = layouter.node(node.id) as { x: number; y: number } | undefined;
    return {
      id: node.id,
      position: {
        x: (laid?.x ?? 0) - NODE_WIDTH / 2,
        y: (laid?.y ?? 0) - NODE_HEIGHT / 2,
      },
      data: {
        label:
          node.kind === "task"
            ? (node.title ?? node.label)
            : `${node.kind}: ${node.label}`,
        kind: node.kind,
        status: node.status,
        statusGroup: node.statusGroup,
      },
      style: {
        width: NODE_WIDTH,
        fontSize: 11,
        padding: 6,
        borderRadius: 6,
        ...nodeStyle(node),
      },
    };
  });
  const edges: Edge[] = graph.edges.map((edge) => ({
    id: edge.id,
    source: edge.from,
    target: edge.to,
    markerEnd: { type: MarkerType.ArrowClosed },
    animated: false,
  }));
  return { nodes, edges };
}

export function TaskGraphView({
  graph,
  onOpenTask,
}: {
  graph: TaskGraph;
  onOpenTask: (slug: string) => void;
}) {
  const { nodes, edges } = useMemo(() => layoutGraph(graph), [graph]);
  if (graph.nodes.length === 0) {
    return <Empty description="No tasks match this search." />;
  }
  return (
    <div className="graph-box">
      <Typography.Text type="secondary" className="graph-caption">
        {graph.nodes.length} nodes · {graph.edges.length} dependency edges
        (arrow points to the dependency; click a task to open it)
      </Typography.Text>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        fitView
        minZoom={0.15}
        maxZoom={2}
        onNodeClick={(_event, node) => {
          if (node.data.kind === "task") onOpenTask(node.id);
        }}
      >
        <Background />
        <Controls />
      </ReactFlow>
    </div>
  );
}
