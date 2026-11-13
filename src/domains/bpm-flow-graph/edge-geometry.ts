import { CliError } from "../../errors.js";
import type { ResourceRecord } from "../../resource/core/client.js";
import { stableStringify } from "./graph.js";
import { resolveNodeKind, type NodeGroup } from "./node-catalog.js";

type RecordValue = Record<string, unknown>;

interface Point {
  x: number;
  y: number;
}

interface DesignerNode {
  id: string;
  x: number;
  y: number;
  group: NodeGroup;
}

const EDGE_OFFSET = 30;

/** Apply designer-compatible edge geometry only to independent file imports. */
export function withDesignerEdgeGeometry(canonical: string): string {
  const root = JSON.parse(canonical) as ResourceRecord;
  const process = isRecord(root.process) ? root.process : undefined;
  const nodes = process && isRecord(process.nodes) ? process.nodes : undefined;
  if (!nodes) return canonical;

  const designerNodes = new Map<string, DesignerNode>();
  for (const [id, value] of Object.entries(nodes)) {
    if (!isRecord(value)) continue;
    const group = resolveNodeKind(value).rule?.group;
    if (!group) continue;
    const x = finiteNumber(value.x);
    const y = finiteNumber(value.y);
    if (x === undefined || y === undefined) {
      throw new CliError(`节点 ${id} 的 x/y 必须是有限数值，才能按设计器规则生成连线`, 1, {
        code: "GRAPH_COORDINATE_INVALID"
      });
    }
    designerNodes.set(id, { id, x, y, group });
  }

  for (const [sourceId, source] of designerNodes) {
    const sourceValue = nodes[sourceId];
    if (!isRecord(sourceValue) || !Array.isArray(sourceValue.target)) continue;
    for (const target of sourceValue.target) {
      if (!isRecord(target) || typeof target.targetId !== "string") continue;
      const targetNode = designerNodes.get(target.targetId);
      if (!targetNode) continue;
      const pointsList = edgePoints(source, targetNode);
      target.startPoint = { ...pointsList[0]! };
      target.endPoint = { ...pointsList[pointsList.length - 1]! };
      target.pointsList = pointsList;
      delete target.sourceAnchorId;
      delete target.targetAnchorId;
    }
  }
  return stableStringify(root);
}

function edgePoints(source: DesignerNode, target: DesignerNode): Point[] {
  if (source.x < target.x) {
    const start = anchor(source, "right");
    const end = anchor(target, "left");
    return pointFilter([
      start,
      { x: start.x + EDGE_OFFSET, y: start.y },
      { x: start.x + EDGE_OFFSET, y: end.y },
      end
    ]);
  }
  if (source.x > target.x) {
    const side = source.y >= target.y ? "bottom" : "top";
    const start = anchor(source, side);
    const end = anchor(target, side);
    const offset = side === "bottom" ? EDGE_OFFSET : -EDGE_OFFSET;
    return pointFilter([
      start,
      { x: start.x, y: start.y + offset },
      { x: end.x, y: start.y + offset },
      end
    ]);
  }
  const sourceSide = source.y <= target.y ? "bottom" : "top";
  const targetSide = sourceSide === "bottom" ? "top" : "bottom";
  const start = anchor(source, sourceSide);
  const end = anchor(target, targetSide);
  const middleY = (start.y + end.y) / 2;
  return pointFilter([
    start,
    { x: start.x, y: middleY },
    { x: end.x, y: middleY },
    end
  ]);
}

type AnchorSide = "right" | "bottom" | "left" | "top";

function anchor(node: DesignerNode, side: AnchorSide): Point {
  if (node.group === "event") return eventAnchor(node, side);
  if (node.group === "gateway") return gatewayAnchor(node, side);
  return taskAnchor(node, side);
}

function eventAnchor(node: DesignerNode, side: AnchorSide): Point {
  const radius = 15;
  switch (side) {
    case "right": return { x: node.x + radius, y: node.y };
    case "bottom": return { x: node.x, y: node.y + radius };
    case "left": return { x: node.x - radius, y: node.y };
    case "top": return { x: node.x, y: node.y - radius };
  }
}

function taskAnchor(node: DesignerNode, side: AnchorSide): Point {
  const halfWidth = 65;
  const halfHeight = 20;
  switch (side) {
    case "right": return { x: node.x + halfWidth, y: node.y };
    case "bottom": return { x: node.x, y: node.y + halfHeight };
    case "left": return { x: node.x - halfWidth, y: node.y };
    case "top": return { x: node.x, y: node.y - halfHeight };
  }
}

function gatewayAnchor(node: DesignerNode, side: AnchorSide): Point {
  switch (side) {
    case "right": return { x: node.x + 22, y: node.y - 10 };
    case "bottom": return { x: node.x, y: node.y + 35 };
    case "left": return { x: node.x - 22, y: node.y - 10 };
    case "top": return { x: node.x, y: node.y - 33 };
  }
}

function pointFilter(points: Point[]): Point[] {
  let index = 1;
  while (index < points.length - 1) {
    const previous = points[index - 1]!;
    const current = points[index]!;
    const next = points[index + 1]!;
    if ((previous.x === current.x && current.x === next.x) ||
        (previous.y === current.y && current.y === next.y)) {
      points.splice(index, 1);
    } else {
      index += 1;
    }
  }
  return points;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRecord(value: unknown): value is ResourceRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
