import { describe, expect, it } from "vitest";
import { withDesignerEdgeGeometry } from "../src/domains/bpm-flow-graph/edge-geometry.js";
import { stableStringify } from "../src/domains/bpm-flow-graph/graph.js";

type RecordValue = Record<string, unknown>;

function graph(source: RecordValue, target: RecordValue): RecordValue {
  return {
    process: {
      name: "连线测试",
      startUEL: {},
      nodes: {
        [String(source.id)]: source,
        [String(target.id)]: target
      }
    }
  };
}

function node(id: string, type: string, x: number, y: number, targetId?: string): RecordValue {
  const value: RecordValue = {
    id,
    name: id,
    x,
    y,
    target: targetId ? [{ targetId, uel: {} }] : [],
    nodeConfig: {}
  };
  if (["StartEvent", "EndEvent"].includes(type)) {
    value.type = type;
  } else if (type.includes("Gateway")) {
    value.type = type;
    value.busType = type;
  } else {
    value.type = "UserTask";
    value.nodeType = type;
  }
  return value;
}

describe("新增 BPM 图的设计器连线坐标", () => {
  it("任务正向连接网关时使用真实左右锚点", () => {
    const input = graph(
      node("Approve_1", "Approve", 100, 100, "ExclusiveGateway_1"),
      node("ExclusiveGateway_1", "ExclusiveGateway", 400, 100)
    );

    const result = withDesignerEdgeGeometry(stableStringify(input));
    const parsed = JSON.parse(result) as RecordValue;
    const nodes = (parsed.process as RecordValue).nodes as RecordValue;
    const edge = ((nodes.Approve_1 as RecordValue).target as RecordValue[])[0]!;

    expect(edge.startPoint).toEqual({ x: 165, y: 100 });
    expect(edge.endPoint).toEqual({ x: 378, y: 90 });
    expect(edge.pointsList).toEqual([
      { x: 165, y: 100 },
      { x: 195, y: 100 },
      { x: 195, y: 90 },
      { x: 378, y: 90 }
    ]);
  });

  it("网关正向连接任务时保留网关的纵向锚点偏移", () => {
    const input = graph(
      node("ExclusiveGateway_1", "ExclusiveGateway", 100, 100, "Approve_1"),
      node("Approve_1", "Approve", 400, 300)
    );

    const result = withDesignerEdgeGeometry(stableStringify(input));
    const parsed = JSON.parse(result) as RecordValue;
    const nodes = (parsed.process as RecordValue).nodes as RecordValue;
    const edge = ((nodes.ExclusiveGateway_1 as RecordValue).target as RecordValue[])[0]!;

    expect(edge.startPoint).toEqual({ x: 122, y: 90 });
    expect(edge.endPoint).toEqual({ x: 335, y: 300 });
  });

  it("回退连线使用下方锚点并保持正交路径", () => {
    const input = graph(
      node("Approve_1", "Approve", 400, 300, "Normal_1"),
      node("Normal_1", "Normal", 100, 100)
    );

    const result = withDesignerEdgeGeometry(stableStringify(input));
    const parsed = JSON.parse(result) as RecordValue;
    const nodes = (parsed.process as RecordValue).nodes as RecordValue;
    const edge = ((nodes.Approve_1 as RecordValue).target as RecordValue[])[0]!;

    expect(edge.startPoint).toEqual({ x: 400, y: 320 });
    expect(edge.endPoint).toEqual({ x: 100, y: 120 });
    expect(edge.pointsList).toEqual([
      { x: 400, y: 320 },
      { x: 400, y: 350 },
      { x: 100, y: 350 },
      { x: 100, y: 120 }
    ]);
  });

  it("同列事件和任务使用圆形半径及任务上锚点，并去除共线点", () => {
    const input = graph(
      node("StartEvent_1", "StartEvent", 100, 100, "Normal_1"),
      node("Normal_1", "Normal", 100, 300)
    );

    const result = withDesignerEdgeGeometry(stableStringify(input));
    const parsed = JSON.parse(result) as RecordValue;
    const nodes = (parsed.process as RecordValue).nodes as RecordValue;
    const edge = ((nodes.StartEvent_1 as RecordValue).target as RecordValue[])[0]!;

    expect(edge.startPoint).toEqual({ x: 100, y: 115 });
    expect(edge.endPoint).toEqual({ x: 100, y: 280 });
    expect(edge.pointsList).toEqual([
      { x: 100, y: 115 },
      { x: 100, y: 280 }
    ]);
  });

  it("覆盖手工错误坐标且重复生成结果一致", () => {
    const input = graph(
      node("StartEvent_1", "StartEvent", 100, 100, "EndEvent_1"),
      node("EndEvent_1", "EndEvent", 500, 100)
    );
    const source = (input.process as RecordValue).nodes as RecordValue;
    const edge = ((source.StartEvent_1 as RecordValue).target as RecordValue[])[0]!;
    edge.startPoint = { x: -1, y: -1 };
    edge.endPoint = { x: -2, y: -2 };
    edge.pointsList = [{ x: -1, y: -1 }, { x: -2, y: -2 }];
    edge.sourceAnchorId = "stale";

    const once = withDesignerEdgeGeometry(stableStringify(input));
    expect(withDesignerEdgeGeometry(once)).toBe(once);
    expect(once).not.toContain("stale");
    expect(once).not.toContain('"x":-1');
    expect(once).not.toContain('"x":-2');
  });
});


describe("新增 BPM 图的坐标校验", () => {
  it("节点坐标不是有限数值时返回稳定错误码", () => {
    const input = graph(
      node("StartEvent_1", "StartEvent", Number.NaN, 100, "EndEvent_1"),
      node("EndEvent_1", "EndEvent", 500, 100)
    );

    expect(() => withDesignerEdgeGeometry(stableStringify(input))).toThrowError(
      expect.objectContaining({
        code: "GRAPH_COORDINATE_INVALID",
        message: expect.stringContaining("StartEvent_1")
      })
    );
  });
});
