import { afterEach, describe, expect, it } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renderCliError } from "../src/errors.js";
import {
  cleanupAll,
  createFixture,
  eadpPage,
  runCommand,
  runExpectError,
  type MockEadpServer
} from "./helpers/index.js";

type RecordValue = Record<string, unknown>;

afterEach(async () => {
  await cleanupAll();
});

function registerRoutes(server: MockEadpServer, multipleOrganizations = false): void {
  server.onEndsWith("/conFlowType/findByPage", (context) => {
    context.json(eadpPage([
      { id: "flow-1", code: "TBS_PROJECT", name: "项目流程", businessEntityId: "entity-1" },
      { id: "flow-2", code: "FUND_TRANSFER", name: "资金结算-互转", businessEntityId: "entity-2" }
    ]));
  });
  server.onEndsWith("/conBusinessEntity/findByPage", (context) => {
    context.json(eadpPage([
      { id: "entity-1", code: "com.example.Project", name: "项目" },
      { id: "entity-2", code: "com.example.FundTransfer", name: "资金结算" }
    ]));
  });
  server.onEndsWith("/conBusinessEntity/getConditionPropertiesExplain", (context) => {
    context.json([
      { code: "amount", name: "申请金额", initValue: 0, remark: "金额阈值" },
      { code: "fileType", name: "文件类型", initValue: null, remark: "资料类型" }
    ]);
  });
  server.onEndsWith("/defFlowDefinition/findByPage", (context) => {
    context.json(eadpPage([
      {
        id: "definition-1",
        flowType: { id: "flow-1" },
        name: "默认组织流程",
        orgId: "org-1",
        orgCode: "ORG-001",
        orgName: "研发部",
        flowDefinitionStatus: { code: "Activate", name: "激活" }
      },
      {
        id: "definition-2",
        conFlowType: { id: "flow-2" },
        name: "资金结算-互转",
        orgId: "org-2",
        orgCode: "ORG-002",
        orgName: "财务部",
        flowDefinitionStatus: { code: "Activate", name: "激活" }
      },
      ...(multipleOrganizations ? [{
        id: "definition-3",
        flowTypeId: "flow-1",
        name: "第二组织流程",
        orgId: "org-2",
        orgCode: "ORG-002",
        orgName: "财务部",
        flowDefinitionStatus: "Activate"
      }] : [])
    ]));
  });
  server.onEndsWith("/monForecastBpm/getBusinessInitJsonStringByTypeId", (context) => {
    expect(context.query.get("flowTypeId")).toBe("flow-1");
    context.json(JSON.stringify({ amount: 0, fileType: null, orgId: "" }));
  });
  server.onEndsWith("/monForecastBpm/flowTypeForecast", (context) => {
    context.json({
      defFlowVersionDto: {
        id: "version-1",
        flowDefinitionId: "definition-1",
        versionCode: 3,
        flowDefinitionStatus: "Activate"
      },
      forecastLines: ["edge-start", "edge-manager"],
      forecastNodes: [
        { id: "StartEvent_1", nodeType: "StartEvent", name: "开始" },
        {
          id: "Approve_Manager",
          nodeType: "Approve",
          name: "部门负责人审批",
          executorType: "All",
          chooseExecutorType: "ReadOnly",
          executorList: [{
            id: "user-1",
            code: "manager",
            name: "张经理",
            organizationCode: "ORG-001",
            organizationName: "研发部"
          }]
        },
        { id: "EndEvent_1", nodeType: "EndEvent", name: "结束" }
      ]
    });
  });
  server.onEndsWith("/conBasicInterface/getAllOrg", (context) => {
    context.json([
      { id: "org-1", code: "ORG-001", name: "研发部", children: [] },
      { id: "org-2", code: "ORG-002", name: "财务部", children: [] }
    ]);
  });
}

async function setup(multipleOrganizations = false) {
  const fixture = await createFixture({
    environments: [{ name: "target", tenantCode: "tenant-a", token: "target-token" }]
  });
  registerRoutes(fixture.server("target"), multipleOrganizations);
  return fixture;
}

describe("bpm test：独立流程预测", () => {
  it("flows 列出流程并支持流程或 Entity 关键词筛选", async () => {
    const fixture = await setup();
    const all = JSON.parse(await runCommand(fixture.program(), [
      "bpm", "test", "flows", "--env", "target"
    ])) as RecordValue;
    expect(all).toMatchObject({
      kind: "eadp.bpm.test.flows.v1",
      mode: "forecast",
      sideEffects: false,
      total: 2
    });
    expect(all.flows).toHaveLength(2);
    expect(all.flows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        definitionId: "definition-1",
        selector: "definition-1",
        name: "默认组织流程",
        status: "Activate",
        testable: true,
        flowType: { id: "flow-1", code: "TBS_PROJECT", name: "项目流程" },
        organization: { id: "org-1", code: "ORG-001", name: "研发部" }
      }),
      expect.objectContaining({
        definitionId: "definition-2",
        selector: "definition-2",
        name: "资金结算-互转",
        status: "Activate",
        testable: true,
        flowType: { id: "flow-2", code: "FUND_TRANSFER", name: "资金结算-互转" },
        organization: { id: "org-2", code: "ORG-002", name: "财务部" }
      })
    ]));
    const filtered = JSON.parse(await runCommand(fixture.program(), [
      "bpm", "test", "flows", "--env", "target", "--flow", "互转"
    ])) as RecordValue;
    expect(filtered).toMatchObject({ selector: "互转", total: 1 });
    expect(filtered.flows).toEqual([
      expect.objectContaining({ definitionId: "definition-2", name: "资金结算-互转" })
    ]);
    const empty = JSON.parse(await runCommand(fixture.program(), [
      "bpm", "test", "flows", "--env", "target", "--flow", "不存在"
    ])) as RecordValue;
    expect(empty).toMatchObject({ total: 0, flows: [] });
    expect(fixture.server("target").count("POST", /defFlowDefinition\/findByPage/)).toBe(3);
    expect(fixture.server("target").count("POST", /getConditionPropertiesExplain/)).toBe(0);
    expect(fixture.server("target").count("POST", /flowTypeForecast/)).toBe(0);
  });

  it("plan 未精确匹配完整业务描述时返回结构化流程候选", async () => {
    const fixture = await setup();
    const error = await fixture.program().parseAsync([
      "bpm", "test", "plan", "--env", "target",
      "--flow", "资金结算-互转-先记账后支付"
    ], { from: "user" }).then(
      () => undefined,
      (reason: unknown) => reason
    );
    expect(renderCliError(error)).toMatchObject({
      success: false,
      code: "TEST_FLOW_NOT_FOUND",
      requiredInput: "flow",
      candidates: ["definition-2"]
    });
    expect(fixture.server("target").count("POST", /defFlowDefinition\/findByPage/)).toBe(1);
    expect(fixture.server("target").count("POST", /getConditionPropertiesExplain/)).toBe(0);
    expect(fixture.server("target").count("POST", /flowTypeForecast/)).toBe(0);
  });

  it("plan 返回默认组织、模拟单号和待补充条件", async () => {
    const fixture = await setup();
    const output = JSON.parse(await runCommand(fixture.program(), [
      "bpm", "test", "plan", "--env", "target", "--flow", "项目流程"
    ])) as RecordValue;
    expect(output).toMatchObject({
      kind: "eadp.bpm.test.plan.v1",
      mode: "forecast",
      sideEffects: false,
      flow: { code: "TBS_PROJECT", name: "项目流程" },
      organization: { id: "org-1", code: "ORG-001", name: "研发部" },
      requiredInputs: ["fileType"],
      input: {
        kind: "eadp.bpm.test.v1",
        business: { amount: 0, fileType: null, orgId: "" },
        manualSelectLines: []
      }
    });
    expect((output.simulation as RecordValue).businessCode).toMatch(/^SIM-/);
    expect((output.input as RecordValue).businessCode).toBe(
      (output.simulation as RecordValue).businessCode
    );
    expect(fixture.server("target").count("POST", /monForecastBpm\/flowTypeForecast/)).toBe(0);
  });

  it("plan --out 保存可直接运行的输入并只输出摘要", async () => {
    const fixture = await setup();
    const inputFile = join(fixture.directory, "generated-input.json");
    const output = JSON.parse(await runCommand(fixture.program(), [
      "bpm", "test", "plan", "--env", "target", "--flow", "TBS_PROJECT",
      "--out", inputFile
    ])) as RecordValue;
    expect(output).toMatchObject({
      kind: "eadp.bpm.test.plan-summary.v1",
      inputFile,
      flow: { code: "TBS_PROJECT" },
      requiredInputs: ["fileType"],
      simulation: { instanceCreated: false }
    });
    expect(output.input).toBeUndefined();
    expect(output.organization).toEqual({ id: "org-1", code: "ORG-001", name: "研发部" });
    const input = JSON.parse(await readFile(inputFile, "utf8")) as RecordValue;
    expect(input).toMatchObject({
      kind: "eadp.bpm.test.v1",
      business: { amount: 0, fileType: null, orgId: "" },
      manualSelectLines: []
    });
    expect(fixture.server("target").count("GET", /getBusinessInitJsonStringByTypeId/)).toBe(1);
    (input.business as RecordValue).fileType = "项目资料";
    await writeFile(inputFile, JSON.stringify(input), "utf8");
    const run = JSON.parse(await runCommand(fixture.program(), [
      "bpm", "test", "run", "--env", "target", "--flow", "TBS_PROJECT",
      "--file", inputFile, "--summary"
    ])) as RecordValue;
    expect(run).toMatchObject({
      kind: "eadp.bpm.test.result-summary.v1",
      valid: true,
      pathText: "开始 → 部门负责人审批 → 结束",
      issues: []
    });
    expect(fixture.server("target").count("POST", /flowTypeForecast/)).toBe(1);
  });

  it("run 合并条件并返回路径、边与候选审批人", async () => {
    const fixture = await setup();
    const file = join(fixture.directory, "test.json");
    await writeFile(file, JSON.stringify({
      kind: "eadp.bpm.test.v1",
      businessCode: "SIM-ORDER-001",
      business: { fileType: "项目资料" },
      manualSelectLines: ["manual-edge"]
    }), "utf8");
    const output = JSON.parse(await runCommand(fixture.program(), [
      "bpm", "test", "run", "--env", "target", "--flow", "TBS_PROJECT", "--file", file
    ])) as RecordValue;
    expect(output).toMatchObject({
      kind: "eadp.bpm.test.result.v1",
      sideEffects: false,
      valid: true,
      simulation: {
        businessCode: "SIM-ORDER-001",
        instanceCreated: false,
        business: { amount: 0, fileType: "项目资料", orgId: "" }
      },
      version: { id: "version-1", versionCode: 3 },
      path: ["StartEvent_1", "Approve_Manager", "EndEvent_1"]
    });
    expect(output.approvalNodes).toHaveLength(1);
    const nodes = output.nodes as RecordValue[];
    expect(nodes[1]).toMatchObject({
      id: "Approve_Manager",
      type: "Approve",
      executors: [{ code: "manager", name: "张经理", organizationCode: "ORG-001" }]
    });
    const request = fixture.server("target").requests.find((item) =>
      item.path.endsWith("/monForecastBpm/flowTypeForecast")
    );
    expect(request?.body).toEqual({
      flowTypeId: "flow-1",
      orgId: "org-1",
      businessJsonStr: JSON.stringify({ amount: 0, fileType: "项目资料", orgId: "" }),
      manualSelectLines: ["manual-edge"]
    });
    expect(fixture.server("target").requests.map((item) => item.path)).not.toEqual(
      expect.arrayContaining([
        expect.stringContaining("startDefaultFlow"),
        expect.stringContaining("handleBpmFlow"),
        expect.stringContaining("saveOrDeploy")
      ])
    );
  });

  it("run --out 保存完整结果且终端只输出可读摘要", async () => {
    const fixture = await setup();
    const resultFile = join(fixture.directory, "result.json");
    const output = JSON.parse(await runCommand(fixture.program(), [
      "bpm", "test", "run", "--env", "target", "--flow", "TBS_PROJECT",
      "--data", '{"amount":1000,"fileType":"项目资料"}',
      "--out", resultFile
    ])) as RecordValue;
    expect(output).toMatchObject({
      kind: "eadp.bpm.test.result-summary.v1",
      resultFile,
      valid: true,
      version: { versionCode: 3 },
      pathText: "开始 → 部门负责人审批 → 结束",
      lineCount: 2,
      issues: []
    });
    expect(output.path).toEqual([
      { id: "StartEvent_1", name: "开始", type: "StartEvent" },
      { id: "Approve_Manager", name: "部门负责人审批", type: "Approve" },
      { id: "EndEvent_1", name: "结束", type: "EndEvent" }
    ]);
    expect(output.nodes).toBeUndefined();
    expect(output.lines).toBeUndefined();
    expect(output.simulation).toBeUndefined();
    expect(output.approvalNodes).toHaveLength(1);
    const full = JSON.parse(await readFile(resultFile, "utf8")) as RecordValue;
    expect(full).toMatchObject({
      kind: "eadp.bpm.test.result.v1",
      path: ["StartEvent_1", "Approve_Manager", "EndEvent_1"],
      lines: ["edge-start", "edge-manager"]
    });
    expect(full.nodes).toHaveLength(3);
    expect(fixture.server("target").count("POST", /flowTypeForecast/)).toBe(1);
  });

  it("缺少必要业务条件时停止且不请求预测", async () => {
    const fixture = await setup();
    const message = await runExpectError(fixture.program(), [
      "bpm", "test", "run", "--env", "target", "--flow", "TBS_PROJECT", "--data", '{"amount":1000}'
    ]);
    expect(message).toContain("fileType");
    expect(fixture.server("target").count("POST", /monForecastBpm\/flowTypeForecast/)).toBe(0);
  });

  it("用户改变模板默认 orgId 时仍拒绝且不请求预测", async () => {
    const fixture = await setup();
    const file = join(fixture.directory, "changed-org.json");
    await writeFile(file, JSON.stringify({
      kind: "eadp.bpm.test.v1",
      business: { amount: 0, fileType: "项目资料", orgId: "other-org" },
      manualSelectLines: []
    }), "utf8");
    const message = await runExpectError(fixture.program(), [
      "bpm", "test", "run", "--env", "target", "--flow", "TBS_PROJECT", "--file", file
    ]);
    expect(message).toContain("orgId");
    expect(fixture.server("target").count("POST", /flowTypeForecast/)).toBe(0);
  });

  it("多个定义组织时要求用户选择", async () => {
    const fixture = await setup(true);
    const message = await runExpectError(fixture.program(), [
      "bpm", "test", "plan", "--env", "target", "--flow", "TBS_PROJECT"
    ]);
    expect(message).toContain("--org");
    expect(fixture.server("target").count("GET", /getBusinessInitJsonStringByTypeId/)).toBe(0);
  });

  it("从当前流程定义组织选择覆盖组织，不读取全部组织", async () => {
    const fixture = await setup(true);
    const output = JSON.parse(await runCommand(fixture.program(), [
      "bpm", "test", "plan", "--env", "target", "--flow", "TBS_PROJECT", "--org", "ORG-002"
    ])) as RecordValue;
    expect(output.organization).toMatchObject({ id: "org-2", name: "财务部" });
    expect(fixture.server("target").count("POST", /conBasicInterface\/getAllOrg/)).toBe(0);
  });

  it("按流程定义 ID 选择后固定使用该定义组织", async () => {
    const fixture = await setup(true);
    const output = JSON.parse(await runCommand(fixture.program(), [
      "bpm", "test", "plan", "--env", "target", "--flow", "definition-3"
    ])) as RecordValue;
    expect(output).toMatchObject({
      selectedDefinitionId: "definition-3",
      organization: { id: "org-2", name: "财务部" }
    });
    expect(fixture.server("target").count("POST", /conBasicInterface\/getAllOrg/)).toBe(0);
  });

  it("同 code 流程按唯一名称或 Entity 选择后保持流程 ID", async () => {
    const fixture = await createFixture({
      environments: [{ name: "target", tenantCode: "tenant-a", token: "target-token" }]
    });
    const server = fixture.server("target");
    server.onEndsWith("/conFlowType/findByPage", (context) => {
      context.json(eadpPage([
        {
          id: "flow-fms",
          code: "FUNDS_TRANSFER_REQUEST",
          name: "资金结算-资金互转申请流程",
          businessEntityId: "entity-fms"
        },
        {
          id: "flow-tms",
          code: "FUNDS_TRANSFER_REQUEST",
          name: "司库-资金结算-互转申请单",
          businessEntityId: "entity-tms"
        }
      ]));
    });
    server.onEndsWith("/conBusinessEntity/findByPage", (context) => {
      context.json(eadpPage([
        {
          id: "entity-fms",
          code: "com.example.fms.FundsTransferRequest",
          name: "资金结算-资金互转申请单"
        },
        {
          id: "entity-tms",
          code: "com.example.tms.FundsTransferRequest",
          name: "资金结算-资金互转申请单"
        }
      ]));
    });
    server.onEndsWith("/conBusinessEntity/getConditionPropertiesExplain", (context) => {
      expect(context.query.get("businessEntityCode")).toBe(
        "com.example.fms.FundsTransferRequest"
      );
      context.json([{ code: "settleMode", name: "结算方式", initValue: null }]);
    });
    server.onEndsWith("/defFlowDefinition/findByPage", (context) => {
      context.json(eadpPage([{
        id: "definition-fms",
        flowTypeId: "flow-fms",
        name: "资金结算-互转-先记账后支付",
        orgId: "org-1",
        orgCode: "ORG-001",
        orgName: "研发部",
        flowDefinitionStatus: { code: "Activate", name: "激活" }
      }, {
        id: "definition-tms",
        flowTypeId: "flow-tms",
        name: "司库-资金结算-互转申请单",
        orgId: "org-2",
        orgCode: "ORG-002",
        orgName: "财务部",
        flowDefinitionStatus: { code: "Activate", name: "激活" }
      }]));
    });
    server.onEndsWith("/monForecastBpm/getBusinessInitJsonStringByTypeId", (context) => {
      expect(context.query.get("flowTypeId")).toBe("flow-fms");
      context.json(JSON.stringify({ settleMode: null, orgId: "" }));
    });
    server.onEndsWith("/monForecastBpm/flowTypeForecast", (context) => {
      expect(context.body).toMatchObject({
        flowTypeId: "flow-fms",
        orgId: "org-1",
        businessJsonStr: JSON.stringify({ settleMode: "先记账后支付", orgId: "" })
      });
      context.json({
        defFlowVersionDto: {
          id: "version-fms",
          flowDefinitionId: "definition-fms",
          versionCode: 1,
          flowDefinitionStatus: "Activate"
        },
        forecastLines: ["edge-start", "edge-end"],
        forecastNodes: [
          { id: "StartEvent_1", nodeType: "StartEvent", name: "开始" },
          { id: "EndEvent_1", nodeType: "EndEvent", name: "结束" }
        ]
      });
    });

    const flows = JSON.parse(await runCommand(fixture.program(), [
      "bpm", "test", "flows", "--env", "target", "--flow", "互转"
    ])) as RecordValue;
    expect(flows.flows).toHaveLength(2);
    expect(flows.flows).toEqual(expect.arrayContaining([
      expect.objectContaining({ definitionId: "definition-fms", selector: "definition-fms" }),
      expect.objectContaining({ definitionId: "definition-tms", selector: "definition-tms" })
    ]));

    const plan = JSON.parse(await runCommand(fixture.program(), [
      "bpm", "test", "plan", "--env", "target",
      "--flow", "资金结算-互转-先记账后支付"
    ])) as RecordValue;
    expect(plan).toMatchObject({
      flow: { code: "FUNDS_TRANSFER_REQUEST", name: "资金结算-资金互转申请流程" },
      flowTypeId: "flow-fms",
      selectedDefinitionId: "definition-fms",
      businessEntity: { code: "com.example.fms.FundsTransferRequest" },
      requiredInputs: ["settleMode"]
    });

    const run = JSON.parse(await runCommand(fixture.program(), [
      "bpm", "test", "run", "--env", "target",
      "--flow", "definition-fms",
      "--data", '{"settleMode":"先记账后支付"}'
    ])) as RecordValue;
    expect(run).toMatchObject({
      flow: { code: "FUNDS_TRANSFER_REQUEST", name: "资金结算-资金互转申请流程" },
      path: ["StartEvent_1", "EndEvent_1"]
    });

    const ambiguous = await fixture.program().parseAsync([
      "bpm", "test", "plan", "--env", "target", "--flow", "FUNDS_TRANSFER_REQUEST"
    ], { from: "user" }).then(
      () => undefined,
      (reason: unknown) => reason
    );
    expect(renderCliError(ambiguous)).toMatchObject({
      success: false,
      code: "TEST_FLOW_AMBIGUOUS",
      requiredInput: "flow",
      candidates: ["definition-fms", "definition-tms"]
    });
  });
});
