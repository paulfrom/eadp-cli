import { randomUUID } from "node:crypto";
import { CliError } from "../../errors.js";
import type { ResourceClient, ResourceRecord } from "../../resource/core/client.js";
import { loadFlowConditionsById } from "../bpm-flow-graph/conditions.js";
import { graphReferences } from "../bpm-flow-graph/references.js";
import { planBranchCoverage } from "./coverage.js";

export const BPM_TEST_INPUT_KIND = "eadp.bpm.test.v1" as const;
export const BPM_TEST_FLOWS_KIND = "eadp.bpm.test.flows.v1" as const;
export const BPM_TEST_PLAN_KIND = "eadp.bpm.test.plan.v1" as const;
export const BPM_TEST_PLAN_SUMMARY_KIND = "eadp.bpm.test.plan-summary.v1" as const;
export const BPM_TEST_RESULT_KIND = "eadp.bpm.test.result.v1" as const;
export const BPM_TEST_RESULT_SUMMARY_KIND = "eadp.bpm.test.result-summary.v1" as const;
export const BPM_TEST_COVERAGE_KIND = "eadp.bpm.test.coverage.v1" as const;
export const BPM_TEST_COVERAGE_SUMMARY_KIND = "eadp.bpm.test.coverage-summary.v1" as const;

export interface BpmTestInput {
  kind: typeof BPM_TEST_INPUT_KIND;
  businessCode: string;
  business: Record<string, unknown>;
  manualSelectLines: string[];
}

export interface BpmTestOptions {
  flow: string;
  org?: string;
  business?: Record<string, unknown>;
  businessCode?: string;
  manualSelectLines?: string[];
}

interface FlowContext {
  flow: { code: string; name?: string };
  flowTypeId: string;
  businessEntity: { code: string; name?: string };
  conditions: { code: string; name: string; initValue?: unknown; remark?: string }[];
}

interface BpmTestFlowSummary {
  definitionId: string;
  selector: string;
  defKey?: string;
  name?: string;
  status?: string;
  statusName?: string;
  subProcess: boolean;
  testable: boolean;
  flowType: { id: string; code?: string; name?: string };
  organization: { id?: string; code?: string; name?: string };
  businessEntity?: { code: string; name?: string };
}

interface BpmTestFlowSelection {
  flowTypeId: string;
  definitionId?: string;
}

export async function listBpmTestFlows(
  client: ResourceClient,
  selector?: string
): Promise<Record<string, unknown>> {
  const flows = await loadFlowSummaries(client);
  const keyword = selector?.trim();
  const matches = keyword
    ? flows.filter((flow) => flowSearchTexts(flow).some((value) =>
        value.toLocaleLowerCase().includes(keyword.toLocaleLowerCase())
      ))
    : flows;
  return {
    kind: BPM_TEST_FLOWS_KIND,
    mode: "forecast",
    sideEffects: false,
    ...(keyword ? { selector: keyword } : {}),
    total: matches.length,
    flows: matches,
    nextAction: matches.length > 0
      ? "选择 testable=true 的流程定义，使用 flows[].selector（定义 ID）执行 eadp bpm test plan --env <环境> --flow <selector>。"
      : "未匹配到流程定义；更换明确关键词，或不提供 --flow 查看当前环境全部流程定义。"
  };
}

async function resolveFlowSelector(
  client: ResourceClient,
  selector: string
): Promise<BpmTestFlowSelection> {
  const flows = await loadFlowSummaries(client);
  const normalized = selector.trim().toLocaleLowerCase();
  const exactDefinitions = flows.filter((flow) =>
    definitionSearchTexts(flow).some((value) => value.toLocaleLowerCase() === normalized)
  );
  if (exactDefinitions.length === 1) {
    const selected = exactDefinitions[0]!;
    if (!selected.testable) {
      throw new CliError(`流程定义 ${selected.name ?? selected.definitionId} 未激活、为子流程或缺少预测所需信息`, 1, {
        code: "TEST_FLOW_DEFINITION_NOT_FOUND",
        requiredInput: "flow",
        candidates: []
      });
    }
    return { flowTypeId: selected.flowType.id, definitionId: selected.definitionId };
  }
  if (exactDefinitions.length > 1) {
    throw new CliError(`目标环境 BPM 流程定义不唯一：${selector}；请使用 candidates 中的定义 ID`, 1, {
      code: "TEST_FLOW_AMBIGUOUS",
      requiredInput: "flow",
      candidates: exactDefinitions.map((flow) => flow.selector).sort()
    });
  }

  const flowTypes = flows.filter((flow) =>
    flowTypeSearchTexts(flow).some((value) => value.toLocaleLowerCase() === normalized)
  );
  const flowTypeIds = [...new Set(flowTypes.map((flow) => flow.flowType.id))];
  if (flowTypeIds.length === 1) return { flowTypeId: flowTypeIds[0]! };
  const candidates = flowTypeIds.length > 1 ? flowTypes : flows.filter((flow) =>
    flowSearchTexts(flow).some((value) => {
      const text = value.toLocaleLowerCase();
      return normalized.includes(text) || text.includes(normalized);
    })
  );
  throw new CliError(
    flowTypeIds.length > 1
      ? `目标环境 BPM 流程不唯一：${selector}；请使用 candidates 中的流程定义 ID`
      : candidates.length > 0
        ? `目标环境未精确匹配 BPM 流程定义：${selector}；候选：${candidates.map(flowLabel).join("、")}`
        : `目标环境未找到 BPM 流程定义：${selector}；请执行 eadp bpm test flows --env <环境> 查看可用流程`,
    1,
    {
      code: flowTypeIds.length > 1 ? "TEST_FLOW_AMBIGUOUS" : "TEST_FLOW_NOT_FOUND",
      requiredInput: "flow",
      candidates: candidates.map((flow) => flow.selector).sort()
    }
  );
}

export async function prepareBpmTest(
  client: ResourceClient,
  options: Pick<BpmTestOptions, "flow" | "org">
): Promise<Record<string, unknown>> {
  const flow = await resolveFlowSelector(client, options.flow);
  const context = await loadFlowConditionsById(client, flow.flowTypeId);
  const organization = await resolveOrganization(
    client,
    context.flowTypeId,
    options.org,
    flow.definitionId
  );
  const defaults = await client.invoke(
    "monForecastBpm/getBusinessInitJsonStringByTypeId",
    "GET",
    undefined,
    { flowTypeId: [context.flowTypeId] }
  );
  if (typeof defaults !== "string") {
    throw new CliError("monForecastBpm/getBusinessInitJsonStringByTypeId 未返回业务条件 JSON 字符串");
  }
  const business = parseBusinessJson(defaults, "流程默认条件");
  const businessCode = simulatedBusinessCode();
  return {
    kind: BPM_TEST_PLAN_KIND,
    mode: "forecast",
    sideEffects: false,
    flow: context.flow,
    flowTypeId: context.flowTypeId,
    ...(flow.definitionId ? { selectedDefinitionId: flow.definitionId } : {}),
    businessEntity: context.businessEntity,
    organization: organization.default,
    organizationCandidates: organization.candidates,
    simulation: {
      businessCode,
      instanceCreated: false,
      note: "单号只标识本地预测场景；不创建业务单据或流程实例。"
    },
    requiredInputs: context.conditions
      .filter((condition) => business[condition.code] === null || business[condition.code] === undefined)
      .map((condition) => condition.code),
    conditions: context.conditions.map((condition) => ({
      ...condition,
      value: business[condition.code],
      inputRequired: business[condition.code] === null || business[condition.code] === undefined
    })),
    input: {
      kind: BPM_TEST_INPUT_KIND,
      businessCode,
      business,
      manualSelectLines: []
    },
    nextAction: "确认组织及本次场景相关的条件值，再执行 eadp bpm test run --env <环境> --flow <流程> --file <test.json>；人工排他网关另需选择边 id。",
    limitations: [
      "预测使用流程类型匹配到的已发布激活版本；不启动、不审批、不发布流程。",
      "审批和会签默认预测同意路径；人工排他网关未选择边时，服务端预测第一条边。",
      "审批人为候选执行人；人工选择、工作池认领、动态回调及运行时数据变化可能改变实际结果。",
      "模拟单号不对应真实单据，因此无法读取真实单据关联的固化执行人。"
    ]
  };
}

export async function runBpmTest(
  client: ResourceClient,
  options: BpmTestOptions
): Promise<Record<string, unknown>> {
  const flow = await resolveFlowSelector(client, options.flow);
  const context = await loadFlowConditionsById(client, flow.flowTypeId);
  const organization = await resolveOrganization(
    client,
    context.flowTypeId,
    options.org,
    flow.definitionId
  );
  const defaults = await client.invoke(
    "monForecastBpm/getBusinessInitJsonStringByTypeId",
    "GET",
    undefined,
    { flowTypeId: [context.flowTypeId] }
  );
  if (typeof defaults !== "string") {
    throw new CliError("monForecastBpm/getBusinessInitJsonStringByTypeId 未返回业务条件 JSON 字符串");
  }
  const defaultBusiness = parseBusinessJson(defaults, "流程默认条件");
  const business = {
    ...defaultBusiness,
    ...(options.business ?? {})
  };
  const overrides = Object.fromEntries(
    Object.entries(options.business ?? {}).filter(([key, value]) =>
      !sameJsonValue(value, defaultBusiness[key])
    )
  );
  validateBusiness(business, context, overrides);
  const manualSelectLines = uniqueText(options.manualSelectLines ?? []);
  const forecast = await client.invoke("monForecastBpm/flowTypeForecast", "POST", {
    flowTypeId: context.flowTypeId,
    orgId: requiredText(organization.default.id, "默认组织缺少 ID"),
    businessJsonStr: JSON.stringify(business),
    manualSelectLines
  });
  if (!isRecord(forecast) || !Array.isArray(forecast.forecastNodes) ||
      !Array.isArray(forecast.forecastLines)) {
    throw new CliError("monForecastBpm/flowTypeForecast 返回格式无效");
  }
  const nodes = forecast.forecastNodes.filter(isRecord).map(normalizeNode);
  const issues = nodes.flatMap((node) => node.forecastErrorMessage === undefined ? [] : [{
    code: "FORECAST_EXECUTOR_FAILED",
    nodeId: node.id,
    message: node.forecastErrorMessage
  }]);
  const version = isRecord(forecast.defFlowVersionDto) ? {
    id: text(forecast.defFlowVersionDto.id),
    name: text(forecast.defFlowVersionDto.name),
    flowDefinitionId: text(forecast.defFlowVersionDto.flowDefinitionId),
    versionCode: forecast.defFlowVersionDto.versionCode,
    flowDefinitionStatus: forecast.defFlowVersionDto.flowDefinitionStatus
  } : undefined;
  return {
    kind: BPM_TEST_RESULT_KIND,
    mode: "forecast",
    sideEffects: false,
    valid: issues.length === 0,
    flow: context.flow,
    ...(flow.definitionId ? { selectedDefinitionId: flow.definitionId } : {}),
    businessEntity: context.businessEntity,
    organization: organization.default,
    simulation: {
      businessCode: options.businessCode ?? simulatedBusinessCode(),
      instanceCreated: false,
      business,
      manualSelectLines
    },
    version,
    nodes,
    path: nodes.map((node) => node.id),
    approvalNodes: nodes.filter((node) => node.type === "Approve" || node.type === "CounterSign"),
    lines: forecast.forecastLines,
    issues,
    limitations: [
      "结果为当前条件下的路径和候选审批人预测，不代表真实流程已经执行。",
      "审批和会签默认预测同意路径；人工排他网关未选择边时，服务端预测第一条边。",
      "候选人不等于最终任务归属；人工选择、工作池认领和动态回调以运行时为准。"
    ]
  };
}

export async function coverBpmTest(
  client: ResourceClient,
  options: BpmTestOptions
): Promise<Record<string, unknown>> {
  const baseline = await runBpmTest(client, options);
  const version = isRecord(baseline.version) ? baseline.version : undefined;
  const definitionId = requiredText(version?.flowDefinitionId, "预测结果缺少 flowDefinitionId，无法分析激活版本");
  const versionCode = Number(version?.versionCode);
  if (!Number.isInteger(versionCode) || versionCode < 0) {
    throw new CliError("预测结果缺少有效 versionCode，无法分析激活版本");
  }
  const design = await client.invoke("defFlowVersion/getFlowDesign", "POST", {
    flowDefinitionId: definitionId,
    versionCode
  });
  if (!isRecord(design)) {
    throw new CliError("defFlowVersion/getFlowDesign 返回格式无效");
  }
  const defJson = text(design.defJson);
  if (!defJson) {
    throw new CliError("defFlowVersion/getFlowDesign 未返回激活版本 defJson");
  }
  const simulation = isRecord(baseline.simulation) ? baseline.simulation : {};
  const baseBusiness = isRecord(simulation.business) ? simulation.business : {};
  const baseManualSelectLines = Array.isArray(simulation.manualSelectLines)
    ? simulation.manualSelectLines.filter((value): value is string => typeof value === "string")
    : [];
  const plan = planBranchCoverage(defJson, baseBusiness, baseManualSelectLines);
  const baseBusinessCode = text(simulation.businessCode) ?? simulatedBusinessCode();
  const baselineSignature = scenarioSignature(baseBusiness, baseManualSelectLines);
  const resultCache = new Map<string, Record<string, unknown>>([[baselineSignature, baseline]]);
  const scenarios: Record<string, unknown>[] = [{
    id: "default",
    name: "默认场景",
    reused: false,
    issues: baseline.issues,
    result: baseline
  }];
  const issues: Record<string, unknown>[] = plan.issues.map((issue) => ({ ...issue }));

  for (const scenario of plan.scenarios) {
    const signature = scenarioSignature(scenario.business, scenario.manualSelectLines);
    const cached = resultCache.get(signature);
    const result = cached ?? await runBpmTest(client, {
      flow: options.flow,
      ...(options.org ? { org: options.org } : {}),
      business: scenario.business,
      businessCode: `${baseBusinessCode}-${scenario.id}`,
      manualSelectLines: scenario.manualSelectLines
    });
    resultCache.set(signature, result);
    const targetCovered = Array.isArray(result.lines) && result.lines.includes(scenario.targetEdgeId);
    const scenarioIssues: Record<string, unknown>[] = [];
    if (!targetCovered) {
      scenarioIssues.push({
        code: "BRANCH_TARGET_NOT_REACHED",
        message: `场景未命中目标分支 ${scenario.targetEdgeId}`,
        edgeId: scenario.targetEdgeId
      });
    }
    const resultVersionId = isRecord(result.version) ? text(result.version.id) : undefined;
    if (resultVersionId !== text(version?.id)) {
      scenarioIssues.push({
        code: "COVERAGE_VERSION_CHANGED",
        message: "该场景命中了其他流程版本，结果不计入当前版本覆盖",
        edgeId: scenario.targetEdgeId
      });
    }
    issues.push(...scenarioIssues.map((issue) => ({ ...issue, scenarioId: scenario.id })));
    scenarios.push({
      ...scenario,
      targetCovered,
      reused: cached !== undefined,
      issues: scenarioIssues,
      result
    });
  }

  const coveredNodeIds = new Set<string>();
  const coveredEdgeIds = new Set<string>();
  for (const scenario of scenarios) {
    const result = scenario.result as Record<string, unknown>;
    const resultVersionId = isRecord(result.version) ? text(result.version.id) : undefined;
    if (resultVersionId !== text(version?.id)) continue;
    if (Array.isArray(result.nodes)) {
      for (const node of result.nodes.filter(isRecord)) {
        const id = text(node.id);
        if (id) coveredNodeIds.add(id);
      }
    }
    if (Array.isArray(result.lines)) {
      for (const line of result.lines) if (typeof line === "string") coveredEdgeIds.add(line);
    }
  }
  const branchEdgeIds = [...new Set([
    ...plan.scenarios.map((scenario) => scenario.targetEdgeId),
    ...plan.issues.map((issue) => issue.edgeId).filter((value): value is string => value !== undefined)
  ])];
  const uncoveredNodes = plan.graph.nodes.filter((node) => !coveredNodeIds.has(node.id));
  const uncoveredEdges = plan.graph.edges.filter((edge) => !coveredEdgeIds.has(edge.id));
  const uncoveredBranches = branchEdgeIds.filter((id) => !coveredEdgeIds.has(id));
  const scenarioResults = scenarios.map((scenario) => scenario.result as Record<string, unknown>);
  return {
    kind: BPM_TEST_COVERAGE_KIND,
    mode: "forecast",
    sideEffects: false,
    valid: scenarioResults.every((result) => result.valid === true),
    complete: uncoveredNodes.length === 0 && uncoveredEdges.length === 0 && issues.length === 0,
    flow: baseline.flow,
    ...(baseline.selectedDefinitionId ? { selectedDefinitionId: baseline.selectedDefinitionId } : {}),
    businessEntity: baseline.businessEntity,
    organization: baseline.organization,
    version: baseline.version,
    scope: {
      definitionId,
      versionId: text(version?.id),
      versionCode,
      note: "覆盖率只针对本次预测命中的激活版本；其他定义或版本不计入。"
    },
    scenarioCount: scenarios.length,
    scenarios,
    coverage: {
      totalNodes: plan.graph.nodes.length,
      coveredNodes: coveredNodeIds.size,
      totalEdges: plan.graph.edges.length,
      coveredEdges: coveredEdgeIds.size,
      totalBranches: branchEdgeIds.length,
      coveredBranches: branchEdgeIds.length - uncoveredBranches.length,
      nodes: plan.graph.nodes.map((node) => ({ ...node, covered: coveredNodeIds.has(node.id) })),
      edges: plan.graph.edges.map((edge) => ({ ...edge, covered: coveredEdgeIds.has(edge.id) })),
      uncoveredNodes,
      uncoveredEdges,
      uncoveredBranches
    },
    issues,
    limitations: [
      "所有场景均为只读预测，不创建业务单据、流程实例或待办。",
      "complete=false 时必须根据 uncoveredNodes、uncoveredEdges 和 issues 补充测试值或预测能力。",
      "审批/会签默认只预测同意路径；工作池和动态回调以运行时为准。"
    ]
  };
}

function scenarioSignature(
  business: Record<string, unknown>,
  manualSelectLines: string[]
): string {
  return JSON.stringify([business, [...manualSelectLines].sort()]);
}

export function summarizeBpmTestCoverage(result: Record<string, unknown>): Record<string, unknown> {
  const scenarios = Array.isArray(result.scenarios) ? result.scenarios.filter(isRecord) : [];
  const coverage = isRecord(result.coverage) ? result.coverage : {};
  return {
    kind: BPM_TEST_COVERAGE_SUMMARY_KIND,
    mode: "forecast",
    sideEffects: false,
    valid: result.valid,
    complete: result.complete,
    flow: result.flow,
    ...(text(result.selectedDefinitionId) ? { selectedDefinitionId: text(result.selectedDefinitionId) } : {}),
    version: isRecord(result.version) ? {
      name: text(result.version.name),
      versionCode: result.version.versionCode,
      flowDefinitionStatus: result.version.flowDefinitionStatus
    } : undefined,
    scenarioCount: result.scenarioCount,
    coverage: {
      totalNodes: coverage.totalNodes,
      coveredNodes: coverage.coveredNodes,
      totalEdges: coverage.totalEdges,
      coveredEdges: coverage.coveredEdges,
      totalBranches: coverage.totalBranches,
      coveredBranches: coverage.coveredBranches,
      uncoveredNodes: coverage.uncoveredNodes,
      uncoveredEdges: coverage.uncoveredEdges,
      uncoveredBranches: coverage.uncoveredBranches
    },
    scenarios: scenarios.map((scenario) => {
      const scenarioResult = isRecord(scenario.result) ? scenario.result : {};
      return {
        id: scenario.id,
        name: scenario.name,
        targetEdgeId: scenario.targetEdgeId,
        targetCovered: scenario.targetCovered,
        reused: scenario.reused,
        valid: scenarioResult.valid,
        pathText: isRecord(scenarioResult) ? nodesPathText(scenarioResult.nodes) : "",
        issues: scenario.issues
      };
    }),
    issues: result.issues
  };
}

function nodesPathText(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value.filter(isRecord).map((node) => text(node.name) ?? text(node.id) ?? "未命名节点").join(" → ");
}

export function summarizeBpmTestPlan(plan: Record<string, unknown>): Record<string, unknown> {
  const simulation = isRecord(plan.simulation) ? plan.simulation : {};
  return {
    kind: BPM_TEST_PLAN_SUMMARY_KIND,
    mode: "forecast",
    sideEffects: false,
    flow: plan.flow,
    flowTypeId: plan.flowTypeId,
    ...(text(plan.selectedDefinitionId) ? { selectedDefinitionId: text(plan.selectedDefinitionId) } : {}),
    businessEntity: plan.businessEntity,
    organization: summarizeOrganization(plan.organization),
    simulation: {
      businessCode: text(simulation.businessCode),
      instanceCreated: false
    },
    requiredInputs: plan.requiredInputs,
    conditions: plan.conditions,
    nextAction: "requiredInputs 非空时必须逐项询问用户测试值，禁止代填或直接 run；为空时确认组织和条件后可运行。"
  };
}

export function summarizeBpmTestResult(result: Record<string, unknown>): Record<string, unknown> {
  const nodes = Array.isArray(result.nodes) ? result.nodes.filter(isRecord) : [];
  const simulation = isRecord(result.simulation) ? result.simulation : {};
  const version = isRecord(result.version) ? {
    name: text(result.version.name),
    versionCode: result.version.versionCode,
    flowDefinitionStatus: result.version.flowDefinitionStatus
  } : undefined;
  return {
    kind: BPM_TEST_RESULT_SUMMARY_KIND,
    mode: "forecast",
    sideEffects: false,
    valid: result.valid,
    flow: result.flow,
    ...(text(result.selectedDefinitionId) ? { selectedDefinitionId: text(result.selectedDefinitionId) } : {}),
    businessEntity: result.businessEntity,
    organization: summarizeOrganization(result.organization),
    businessCode: text(simulation.businessCode),
    version,
    path: nodes.map((node) => ({ id: node.id, name: text(node.name), type: text(node.type) })),
    pathText: nodes.map((node) => text(node.name) ?? text(node.id) ?? "未命名节点").join(" → "),
    approvalNodes: result.approvalNodes,
    lineCount: Array.isArray(result.lines) ? result.lines.length : 0,
    issues: result.issues
  };
}

function summarizeOrganization(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  return {
    id: text(value.id),
    code: text(value.code),
    name: text(value.name)
  };
}

export async function readBpmTestInput(path: string): Promise<BpmTestInput> {
  const { readFile } = await import("node:fs/promises");
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (error) {
    throw new CliError(`读取 BPM 测试输入失败：${error instanceof Error ? error.message : String(error)}`, 1, {
      code: "INVALID_ARGUMENT"
    });
  }
  if (!isRecord(value) || value.kind !== BPM_TEST_INPUT_KIND || !isRecord(value.business)) {
    throw new CliError(`BPM 测试输入必须为 { kind: "${BPM_TEST_INPUT_KIND}", business: {...} }`, 1, {
      code: "INVALID_ARGUMENT",
      requiredInput: "file"
    });
  }
  if (value.manualSelectLines !== undefined && !isStringArray(value.manualSelectLines)) {
    throw new CliError("BPM 测试输入 manualSelectLines 必须是边 id 字符串数组", 1, {
      code: "INVALID_ARGUMENT"
    });
  }
  if (value.businessCode !== undefined && typeof value.businessCode !== "string") {
    throw new CliError("BPM 测试输入 businessCode 必须是字符串", 1, {
      code: "INVALID_ARGUMENT"
    });
  }
  return {
    kind: BPM_TEST_INPUT_KIND,
    businessCode: text(value.businessCode) ?? simulatedBusinessCode(),
    business: value.business,
    manualSelectLines: value.manualSelectLines ?? []
  };
}

async function resolveOrganization(
  client: ResourceClient,
  flowTypeId: string,
  selector?: string,
  definitionId?: string
): Promise<{ default: ResourceRecord; candidates: ResourceRecord[] }> {
  const refs = graphReferences(client);
  const definitions = (await refs.flowDefinitions()).filter((definition) =>
    definitionFlowTypeId(definition) === flowTypeId && isUsableDefinition(definition)
  );
  const candidates = uniqueBy(definitions.map(organizationOf), "id");
  if (selector) {
    if (candidates.length > 0) {
      const configured = candidates.filter((organization) =>
        [organization.id, organization.code, organization.name].some((value) => text(value) === selector)
      );
      if (configured.length === 1) {
        return { default: configured[0]!, candidates };
      }
      if (configured.length > 1) {
        throw new CliError(`流程定义组织 ${selector} 不唯一`, 1, {
          code: "TEST_ORGANIZATION_AMBIGUOUS",
          requiredInput: "org",
          candidates: configured.map(organizationLabel)
        });
      }
    }
    const organizations = await refs.organizations();
    const matches = organizations.filter((organization) =>
      [organization.id, organization.code, organization.name].some((value) => text(value) === selector)
    );
    if (matches.length !== 1) {
      throw new CliError(`测试组织 ${selector} ${matches.length === 0 ? "不存在" : "不唯一"}`, 1, {
        code: matches.length === 0 ? "TEST_ORGANIZATION_NOT_FOUND" : "TEST_ORGANIZATION_AMBIGUOUS",
        requiredInput: "org",
        candidates: matches.map(organizationLabel)
      });
    }
    return { default: matches[0]!, candidates };
  }
  if (definitionId) {
    const selected = definitions.find((definition) => text(definition.id) === definitionId);
    if (!selected) {
      throw new CliError(`所选流程定义没有可用于预测的激活版本及所属组织：${definitionId}`, 1, {
        code: "TEST_FLOW_DEFINITION_NOT_FOUND",
        requiredInput: "flow"
      });
    }
    return { default: organizationOf(selected), candidates };
  }
  if (candidates.length !== 1) {
    throw new CliError(
      candidates.length === 0
        ? "流程没有可用于预测的激活定义及所属组织"
        : "流程存在多个定义组织，必须显式指定 --org",
      1,
      {
        code: candidates.length === 0 ? "TEST_FLOW_DEFINITION_NOT_FOUND" : "TEST_ORGANIZATION_AMBIGUOUS",
        requiredInput: "org",
        candidates: candidates.map(organizationLabel)
      }
    );
  }
  return { default: candidates[0]!, candidates };
}

function validateBusiness(
  business: Record<string, unknown>,
  context: FlowContext,
  overrides: Record<string, unknown>
): void {
  const known = new Set(context.conditions.map((condition) => condition.code));
  const unsupported = Object.keys(overrides).filter((key) => !known.has(key));
  if (unsupported.length > 0) {
    throw new CliError(`业务条件不是当前流程发布的字段：${unsupported.join("、")}`, 1, {
      code: "TEST_CONDITION_UNKNOWN",
      requiredInput: "business",
      candidates: [...known]
    });
  }
  if ("orgId" in overrides || "projectId" in overrides) {
    throw new CliError("orgId 由 --org 或流程定义组织提供；projectId 必须来自流程发布的条件字段，不得自造", 1, {
      code: "TEST_CONDITION_UNKNOWN"
    });
  }
  if ("id" in overrides) {
    throw new CliError("business.id 是真实业务单据 ID，当前模拟测试不接受该字段", 1, {
      code: "TEST_CONDITION_UNKNOWN",
      requiredInput: "business"
    });
  }
  const missing = context.conditions
    .filter((condition) => condition.initValue === null || condition.initValue === undefined)
    .filter((condition) => business[condition.code] === null || business[condition.code] === undefined)
    .map((condition) => condition.code);
  if (missing.length > 0) {
    throw new CliError(`请补充业务条件：${missing.join("、")}`, 1, {
      code: "TEST_CONDITION_REQUIRED",
      requiredInput: "business",
      candidates: missing
    });
  }
}

function isUsableDefinition(definition: ResourceRecord): boolean {
  return (definition.flowDefinitionStatus === "Activate" ||
      (isRecord(definition.flowDefinitionStatus) && definition.flowDefinitionStatus.code === "Activate")) &&
    definition.subProcess !== true;
}

function definitionFlowTypeId(definition: ResourceRecord): string | undefined {
  if (text(definition.flowTypeId)) return text(definition.flowTypeId);
  if (isRecord(definition.flowType) && text(definition.flowType.id)) return text(definition.flowType.id);
  return isRecord(definition.conFlowType) ? text(definition.conFlowType.id) : undefined;
}

function parseBusinessJson(value: string, source: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!isRecord(parsed)) throw new Error("顶层必须是 JSON 对象");
    return parsed;
  } catch (error) {
    throw new CliError(`${source}不是有效 JSON 对象：${error instanceof Error ? error.message : String(error)}`);
  }
}

function normalizeNode(node: ResourceRecord): ResourceRecord {
  const executors = Array.isArray(node.executorList) ? node.executorList.filter(isRecord).map((executor) => ({
    id: text(executor.id),
    code: text(executor.code),
    name: text(executor.name),
    organizationCode: text(executor.organizationCode),
    organizationName: text(executor.organizationName),
    positionCode: text(executor.positionCode),
    positionName: text(executor.positionName)
  })) : [];
  return {
    id: requiredText(node.id, "预测节点缺少 ID"),
    name: text(node.name),
    type: text(node.nodeType),
    executorType: text(node.executorType),
    chooseExecutorType: text(node.chooseExecutorType),
    executors,
    forecastErrorMessage: text(node.forecastErrorMessage),
    manualSelected: node.manualSelected === true
  };
}

function organizationOf(definition: ResourceRecord): ResourceRecord {
  return {
    id: requiredText(definition.orgId, `流程定义 ${text(definition.name) ?? text(definition.id) ?? "未知"} 缺少组织 ID`),
    code: text(definition.orgCode),
    name: text(definition.orgName),
    codePath: text(definition.codePath),
    namePath: text(definition.namePath),
    source: "flow-definition"
  };
}

function organizationLabel(organization: ResourceRecord): string {
  return [text(organization.code), text(organization.name), text(organization.id)]
    .filter((value): value is string => value !== undefined).join("/");
}

async function loadFlowSummaries(client: ResourceClient): Promise<BpmTestFlowSummary[]> {
  const refs = graphReferences(client);
  const [definitions, flows, entities] = await Promise.all([
    refs.flowDefinitions(),
    refs.flowTypes(),
    refs.businessEntities()
  ]);
  return definitions.flatMap((definition) => {
    const definitionId = text(definition.id);
    const flowTypeId = definitionFlowTypeId(definition);
    if (!definitionId || !flowTypeId) return [];
    const embeddedFlowType = isRecord(definition.flowType)
      ? definition.flowType
      : isRecord(definition.conFlowType) ? definition.conFlowType : {};
    const flowType = flows.find((item) => text(item.id) === flowTypeId) ?? embeddedFlowType;
    const flowTypeCode = text(flowType.code);
    const flowTypeName = text(flowType.name);
    const entity = entities.find((item) => text(item.id) === text(flowType.businessEntityId));
    const entityCode = text(entity?.code);
    const entityName = text(entity?.name);
    const defKey = text(definition.defKey);
    const name = text(definition.name);
    const status = isRecord(definition.flowDefinitionStatus)
      ? text(definition.flowDefinitionStatus.code)
      : text(definition.flowDefinitionStatus);
    const statusName = isRecord(definition.flowDefinitionStatus)
      ? text(definition.flowDefinitionStatus.name)
      : undefined;
    const organizationId = text(definition.orgId);
    const organizationCode = text(definition.orgCode);
    const organizationName = text(definition.orgName);
    return [{
      definitionId,
      selector: definitionId,
      ...(defKey ? { defKey } : {}),
      ...(name ? { name } : {}),
      ...(status ? { status } : {}),
      ...(statusName ? { statusName } : {}),
      subProcess: definition.subProcess === true,
      testable: isUsableDefinition(definition) && organizationId !== undefined,
      flowType: {
        id: flowTypeId,
        ...(flowTypeCode ? { code: flowTypeCode } : {}),
        ...(flowTypeName ? { name: flowTypeName } : {})
      },
      organization: {
        ...(organizationId ? { id: organizationId } : {}),
        ...(organizationCode ? { code: organizationCode } : {}),
        ...(organizationName ? { name: organizationName } : {})
      },
      ...(entityCode ? {
        businessEntity: {
          code: entityCode,
          ...(entityName ? { name: entityName } : {})
        }
      } : {})
    }];
  }).sort((left, right) =>
    (left.name ?? left.definitionId).localeCompare(right.name ?? right.definitionId) ||
    left.definitionId.localeCompare(right.definitionId)
  );
}

function definitionSearchTexts(flow: BpmTestFlowSummary): string[] {
  return [flow.definitionId, flow.defKey, flow.name]
    .filter((value): value is string => value !== undefined);
}

function flowTypeSearchTexts(flow: BpmTestFlowSummary): string[] {
  return [
    flow.flowType.id,
    flow.flowType.code,
    flow.flowType.name,
    flow.businessEntity?.code,
    flow.businessEntity?.name
  ].filter((value): value is string => value !== undefined);
}

function flowSearchTexts(flow: BpmTestFlowSummary): string[] {
  return [
    ...definitionSearchTexts(flow),
    ...flowTypeSearchTexts(flow),
    flow.organization.code,
    flow.organization.name
  ].filter((value): value is string => value !== undefined);
}

function flowLabel(flow: BpmTestFlowSummary): string {
  const name = flow.name ?? flow.definitionId;
  return flow.organization.name ? `${name}(${flow.organization.name})` : name;
}

function uniqueBy(values: ResourceRecord[], field: string): ResourceRecord[] {
  return [...new Map(values.map((value) => [requiredText(value[field], `组织缺少 ${field}`), value])).values()];
}

function uniqueText(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function simulatedBusinessCode(): string {
  return `SIM-${randomUUID().replaceAll("-", "").toUpperCase()}`;
}

function sameJsonValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) &&
      left.length === right.length && left.every((value, index) => sameJsonValue(value, right[index]));
  }
  if (isRecord(left) || isRecord(right)) {
    if (!isRecord(left) || !isRecord(right)) return false;
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    return sameJsonValue(leftKeys, rightKeys) &&
      leftKeys.every((key) => sameJsonValue(left[key], right[key]));
  }
  return false;
}

function requiredText(value: unknown, message: string): string {
  const result = text(value);
  if (!result) throw new CliError(message);
  return result;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function isRecord(value: unknown): value is ResourceRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
