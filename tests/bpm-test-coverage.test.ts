import { afterEach, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { planBranchCoverage } from "../src/domains/bpm-test/coverage.js";
import {
  cleanupAll,
  createFixture,
  eadpPage,
  runCommand
} from "./helpers/index.js";

type RecordValue = Record<string, unknown>;

afterEach(async () => {
  await cleanupAll();
});

function branchGraph(expression = "#{amount>10}"): string {
  return JSON.stringify({
    process: {
      nodes: {
        StartEvent_1: {
          id: "StartEvent_1",
          type: "StartEvent",
          name: "开始",
          target: [{ id: "edge-start", targetId: "Gateway_1" }]
        },
        Gateway_1: {
          id: "Gateway_1",
          type: "ExclusiveGateway",
          name: "金额网关",
          target: [
            {
              id: "edge-high",
              targetId: "Approve_High",
              uel: { name: "大额", logicUel: "金额>10", groovyUel: expression }
            },
            { id: "edge-default", targetId: "EndEvent_1", uel: { isDefault: true } }
          ]
        },
        Approve_High: {
          id: "Approve_High",
          type: "UserTask",
          nodeType: "Approve",
          name: "分管领导审批",
          target: [{ id: "edge-high-end", targetId: "EndEvent_1" }]
        },
        EndEvent_1: { id: "EndEvent_1", type: "EndEvent", name: "结束" }
      }
    }
  });
}

describe("bpm test cover：激活版本分支覆盖", () => {
  it("构造不同条件参数并覆盖全部分支、节点和连线", async () => {
    const fixture = await createFixture({
      environments: [{ name: "target", tenantCode: "tenant-a", token: "target-token" }]
    });
    const server = fixture.server("target");
    server.onEndsWith("/conFlowType/findByPage", (context) => {
      context.json(eadpPage([
        { id: "flow-1", code: "TBS_PROJECT", name: "项目流程", businessEntityId: "entity-1" }
      ]));
    });
    server.onEndsWith("/conBusinessEntity/findByPage", (context) => {
      context.json(eadpPage([
        { id: "entity-1", code: "com.example.Project", name: "项目" }
      ]));
    });
    server.onEndsWith("/conBusinessEntity/getConditionPropertiesExplain", (context) => {
      context.json([
        { code: "amount", name: "金额", initValue: 0 },
        { code: "orgId", name: "组织", initValue: "" }
      ]);
    });
    server.onEndsWith("/defFlowDefinition/findByPage", (context) => {
      context.json(eadpPage([{
        id: "definition-1",
        flowTypeId: "flow-1",
        name: "金额审批流程",
        orgId: "org-1",
        orgName: "研发部",
        flowDefinitionStatus: "Activate"
      }]));
    });
    server.onEndsWith("/monForecastBpm/getBusinessInitJsonStringByTypeId", (context) => {
      context.json(JSON.stringify({ amount: 0, orgId: "" }));
    });
    server.onEndsWith("/defFlowVersion/getFlowDesign", (context) => {
      expect(context.body).toEqual({ flowDefinitionId: "definition-1", versionCode: 3 });
      context.json({ defJson: branchGraph() });
    });
    server.onEndsWith("/monForecastBpm/flowTypeForecast", (context) => {
      const request = context.body as RecordValue;
      const business = JSON.parse(String(request.businessJsonStr)) as RecordValue;
      const high = Number(business.amount) > 10;
      context.json({
        defFlowVersionDto: {
          id: "version-1",
          flowDefinitionId: "definition-1",
          name: "金额审批流程",
          versionCode: 3,
          flowDefinitionStatus: "Activate"
        },
        forecastLines: high
          ? ["edge-start", "edge-high", "edge-high-end"]
          : ["edge-start", "edge-default"],
        forecastNodes: [
          { id: "StartEvent_1", nodeType: "StartEvent", name: "开始" },
          { id: "Gateway_1", nodeType: "ExclusiveGateway", name: "金额网关" },
          ...(high ? [{
            id: "Approve_High",
            nodeType: "Approve",
            name: "分管领导审批",
            executorList: [{ id: "user-1", code: "leader", name: "分管领导" }]
          }] : []),
          { id: "EndEvent_1", nodeType: "EndEvent", name: "结束" }
        ]
      });
    });

    const resultFile = join(fixture.directory, "coverage.json");
    const output = JSON.parse(await runCommand(fixture.program(), [
      "bpm", "test", "cover", "--env", "target", "--flow", "definition-1",
      "--out", resultFile
    ])) as RecordValue;
    expect(output).toMatchObject({
      kind: "eadp.bpm.test.coverage-summary.v1",
      resultFile,
      valid: true,
      complete: true,
      scenarioCount: 3,
      coverage: {
        totalNodes: 4,
        coveredNodes: 4,
        totalEdges: 4,
        coveredEdges: 4,
        totalBranches: 2,
        coveredBranches: 2,
        uncoveredNodes: [],
        uncoveredEdges: [],
        uncoveredBranches: []
      }
    });
    const scenarios = output.scenarios as RecordValue[];
    expect(scenarios).toHaveLength(3);
    expect(scenarios[1]).toMatchObject({
      targetEdgeId: "edge-high",
      targetCovered: true,
      pathText: "开始 → 金额网关 → 分管领导审批 → 结束"
    });
    const full = JSON.parse(await readFile(resultFile, "utf8")) as RecordValue;
    const fullScenarios = full.scenarios as RecordValue[];
    const highResult = fullScenarios[1]!.result as RecordValue;
    expect((highResult.simulation as RecordValue).business).toMatchObject({ amount: 11 });
    expect(server.count("POST", /flowTypeForecast/)).toBe(2);
    expect(server.count("POST", /getFlowDesign/)).toBe(1);
  });

  it("支持布尔组合和默认分支参数构造", () => {
    const graph = branchGraph('#{amount>=10&&fileType=="A"}');
    const plan = planBranchCoverage(graph, { amount: 0, fileType: "" }, []);
    expect(plan.issues).toEqual([]);
    expect(plan.scenarios).toHaveLength(2);
    expect(plan.scenarios.find((scenario) => scenario.targetEdgeId === "edge-high")?.business)
      .toMatchObject({ amount: 10, fileType: "A" });
    expect(plan.scenarios.find((scenario) => scenario.targetEdgeId === "edge-default")?.business.amount)
      .toBe(0);
  });

  it("无法可靠构造的表达式明确标记未覆盖", () => {
    const plan = planBranchCoverage(branchGraph("#{amount > today}"), { amount: 0 }, []);
    expect(plan.scenarios).toEqual([]);
    expect(plan.issues).toEqual([
      expect.objectContaining({
        code: "CONDITION_EXPRESSION_UNSUPPORTED",
        edgeId: "edge-high"
      }),
      expect.objectContaining({
        code: "CONDITION_EXPRESSION_UNSUPPORTED",
        edgeId: "edge-default"
      })
    ]);
  });
});
