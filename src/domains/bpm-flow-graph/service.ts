import { CliError } from "../../errors.js";
import { isRecord, type ResourceClient, type ResourceRecord } from "../../resource/core/client.js";
import {
  DependencyResolutionError,
  RecordMappingError,
  type BlockingIssue,
  type MissingDependency
} from "../../resource/core/errors.js";
import type {
  ResourceAggregatePlan,
  ResourceAggregatePlanContext,
  ResourceApplyContext,
  ResourcePhaseHooks,
  ResourcePlanChange,
  ResourceVerifyContext
} from "../../resource/core/engine.js";
import { selectFlow } from "../bpm/selection.js";
import { inspectCanonicalGraph } from "./analysis.js";
import { definitionName, definitionsNamed } from "./definition.js";
import { toCanonical } from "./graph.js";
import { graphReferences } from "./references.js";
import {
  planGraphDraft,
  readCanonicalGraphDraft,
  readFlowDesign,
  verifyGraphDrafts,
  writeGraphDrafts,
  type GraphTransferChange
} from "./transfer.js";

type RecordValue = Record<string, unknown>;

/** BPM graph migration hooks: aggregate planning, draft write, draft read-back. */
export const bpmFlowGraphPhaseHooks: ResourcePhaseHooks = {
  aggregatePlan: planFlowGraphs,
  apply: applyFlowGraphs,
  verify: verifyFlowGraphs
};

async function planFlowGraphs(
  context: ResourceAggregatePlanContext
): Promise<ResourceAggregatePlan> {
  const selector = context.selectors.flow?.trim();
  if (!selector) {
    throw new CliError(
      "resource bpm-flow-graph compare/sync 必须提供 --select flow=<流程类型 code/名称/Entity code>",
      1,
      { code: "REQUIRED_SELECTOR_MISSING", requiredInput: "selector" }
    );
  }

  const sourceRefs = graphReferences(context.sourceClient);
  const targetRefs = graphReferences(context.targetClient);
  const sourceFlows = await sourceRefs.flowTypes();
  const sourceEntities = await sourceRefs.businessEntities();
  const sourceFlow = selectFlow(sourceFlows, sourceEntities, selector);
  const flowCode = requiredMappedText(sourceFlow.code, "源流程类型缺少 code");
  const sourceFlowId = requiredMappedText(sourceFlow.id, "源流程类型缺少 ID");

  const sourceDefinitions = (await sourceRefs.flowDefinitions())
    .filter((definition) => definition.flowTypeId === sourceFlowId);
  if (sourceDefinitions.length === 0) {
    return {
      changes: [blockedChange(`${flowCode}`, [{
        resource: "defFlowDefinition",
        field: "flowTypeId",
        reason: "invalid",
        value: sourceFlowId,
        message: `源流程类型 ${flowCode} 下没有流程图定义`
      }])],
      details: {
        graphReadiness: {
          flow: flowCode,
          sourceDefinitions: 0,
          targetDefinitions: 0,
          definitions: [],
          state: "source-empty"
        },
        nextActions: [{
          action: "DRAW_IN_DESIGNER",
          message: "源环境没有设计稿，无法从零建图；请先在 BPM 设计器落稿，或使用 bpm graph import 导入文件"
        }]
      }
    };
  }

  const targetFlows = await targetRefs.flowTypes();
  const targetFlowMatches = targetFlows.filter((flow) => sameText(flow.code, flowCode));
  const targetFlow = targetFlowMatches.length === 1 ? targetFlowMatches[0]! : undefined;
  const targetFlowDependency = targetFlowMatches.length === 1
    ? undefined
    : dependency("conFlowType", flowCode, targetFlowMatches.length);
  const targetDefinitions = targetFlow
    ? (await targetRefs.flowDefinitions()).filter((definition) => definition.flowTypeId === targetFlow.id)
    : [];

  const nameCounts = new Map<string, number>();
  for (const definition of sourceDefinitions) {
    const name = textValue(definition.name);
    if (name) {
      const key = definitionName(name);
      nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
    }
  }

  const changes: ResourcePlanChange[] = [];
  const graphWarnings: BlockingIssue[] = [];
  for (const sourceDefinition of sourceDefinitions) {
    const name = textValue(sourceDefinition.name);
    const key = name ? `${flowCode}/${name}` : `${flowCode}/<缺少名称>`;
    if (!name) {
      changes.push(blockedChange(key, [{
        resource: "defFlowDefinition",
        field: "name",
        reason: "invalid",
        value: textValue(sourceDefinition.id) ?? null,
        message: "源流程定义缺少名称"
      }]));
      continue;
    }
    if ((nameCounts.get(definitionName(name)) ?? 0) > 1) {
      changes.push(blockedChange(key, [{
        resource: "defFlowDefinition",
        field: "name",
        reason: "ambiguous",
        value: name,
        message: `源流程类型 ${flowCode} 下存在同名流程定义：${name}`
      }]));
      continue;
    }

    let before: RecordValue | null = null;
    if (targetFlowDependency) {
      const matches = definitionsNamed(targetDefinitions, name);
      const targetDefinition = matches.length === 1 ? matches[0] : undefined;
      before = targetDefinition
        ? {
            flow: flowCode,
            name,
            graph: await readCanonicalGraphDraft(context.targetClient, targetRefs, targetDefinition)
          }
        : null;
      changes.push(blockedChange(key, [], [targetFlowDependency], before));
      continue;
    }

    try {
      const sourceDefinitionId = requiredMappedText(sourceDefinition.id, "源流程定义缺少 ID");
      const sourceDesign = await readFlowDesign(context.sourceClient, sourceDefinitionId);
      const sourceJson = designJson(sourceDesign, `源流程定义 ${name} 没有设计稿`);
      const graph = await toCanonical(sourceJson, sourceRefs);
      graphWarnings.push(...inspectCanonicalGraph(graph).warnings);
      const transfer = await planGraphDraft(context.targetClient, targetRefs, {
        flow: flowCode,
        flowTypeId: requiredMappedText(targetFlow!.id, "目标流程类型缺少 ID"),
        definitions: targetDefinitions,
        name,
        canonical: graph
      });
      before = transfer.definitionId
        ? { flow: flowCode, name, graph: transfer.beforeGraph }
        : null;
      changes.push({
        key,
        action: transfer.action,
        changedFields: transfer.action === "create" || transfer.action === "update" ? ["graph"] : [],
        before,
        desired: transfer.action === "blocked" ? null : { flow: flowCode, name, graph },
        id: transfer.definitionId ?? null,
        ...(transfer.blockingIssues === undefined ? {} : { blockingIssues: transfer.blockingIssues }),
        ...(transfer.missingDependencies === undefined ? {} : { missingDependencies: transfer.missingDependencies })
      });
    } catch (error) {
      if (error instanceof RecordMappingError) {
        changes.push(blockedChange(key, error.blockingIssues, [], before));
        continue;
      }
      if (error instanceof DependencyResolutionError) {
        changes.push(blockedChange(key, [], error.missingDependencies, before));
        continue;
      }
      throw error;
    }
  }

  return {
    changes,
    details: {
      ...buildGraphDetails({
        flowCode,
        sourceDefinitions,
        targetDefinitions,
        changes
      }),
      ...(graphWarnings.length === 0 ? {} : { graphWarnings: dedupeIssues(graphWarnings) })
    }
  };
}

function buildGraphDetails(options: {
  flowCode: string;
  sourceDefinitions: ResourceRecord[];
  targetDefinitions: ResourceRecord[];
  changes: ResourcePlanChange[];
}): Record<string, unknown> {
  const definitions = options.sourceDefinitions
    .map((definition) => textValue(definition.name))
    .filter((name): name is string => name !== undefined);
  const state = options.sourceDefinitions.length === 0
    ? "source-empty"
    : options.targetDefinitions.length === 0
      ? "source-only"
      : "ready";
  const nextActions: Record<string, unknown>[] = [];
  const blocked = options.changes.filter((change) => change.action === "blocked");
  const missing = new Set<string>();
  for (const change of blocked) {
    for (const dependency of change.missingDependencies ?? []) missing.add(dependency.resource);
  }
  if (missing.size > 0) {
    nextActions.push({
      action: "CREATE_DEPENDENCIES",
      resources: [...missing].sort(),
      message: "目标环境缺少图引用的页面/接口/人员/岗位等；补齐后重新预览"
    });
  }
  if (blocked.some((change) =>
    (change.blockingIssues ?? []).some((issue) => issue.message.includes("CallActivity")))) {
    nextActions.push({
      action: "REMOVE_CALL_ACTIVITY",
      message: "v1 不支持子流程；请在 BPM 设计器中展开子流程或移除该节点"
    });
  }
  if (blocked.some((change) =>
    (change.blockingIssues ?? []).some((issue) => issue.message.includes("ProjectPosition")))) {
    nextActions.push({
      action: "REPLACE_PROJECT_POSITION",
      message: "v1 不支持项目岗位；请改用可跨环境映射的岗位/岗位类别/人员"
    });
  }
  if (blocked.some((change) =>
    (change.blockingIssues ?? []).some((issue) => issue.message.includes("智能审核")))) {
    nextActions.push({
      action: "REMOVE_SMART_AUDIT",
      message: "v1 不支持智能审核/规则检查；请在 BPM 设计器中移除相关配置"
    });
  }
  if (options.changes.some((change) => change.action === "create" || change.action === "update")) {
    nextActions.push({
      action: "PUBLISH_IN_DESIGNER",
      message: "同步只写草稿；需要生效时在 BPM 设计器发布该流程"
    });
  }
  return {
    graphReadiness: {
      flow: options.flowCode,
      sourceDefinitions: options.sourceDefinitions.length,
      targetDefinitions: options.targetDefinitions.length,
      definitions,
      state
    },
    nextActions
  };
}

async function applyFlowGraphs(
  writable: ResourcePlanChange[],
  client: ResourceClient,
  context: ResourceApplyContext
): Promise<void> {
  const drafts = writable.filter((change) => change.action === "create" || change.action === "update");
  if (drafts.length === 0) return;
  const flow = requiredField(drafts[0]!.desired ?? {}, "flow", `流程图变更 ${drafts[0]!.key} 缺少 flow`);
  const transfers: GraphTransferChange[] = drafts.map((change) => {
    if (!change.desired) throw new CliError(`流程图变更 ${change.key} 缺少待写入数据`);
    return {
      name: requiredField(change.desired, "name", `流程图变更 ${change.key} 缺少 name`),
      action: change.action as "create" | "update",
      canonical: requiredField(change.desired, "graph", `流程图变更 ${change.key} 缺少 graph`),
      ...(textValue(change.id) ? { definitionId: textValue(change.id)! } : {})
    };
  });
  await writeGraphDrafts(client, flow, transfers, context.recorder);
  for (const [index, transfer] of transfers.entries()) {
    if (transfer.definitionId) drafts[index]!.id = transfer.definitionId;
  }
}

async function verifyFlowGraphs(
  client: ResourceClient,
  context: ResourceVerifyContext
): Promise<boolean> {
  const changes = context.plan.changes.filter((change) =>
    change.action !== "blocked" && change.action !== "delete"
  );
  if (changes.length === 0) return true;
  const flow = textValue(changes[0]!.desired?.flow);
  if (!flow) return false;
  const transfers: GraphTransferChange[] = [];
  for (const change of changes) {
    const name = textValue(change.desired?.name);
    const canonical = textValue(change.desired?.graph);
    if (!name || !canonical || (change.action !== "create" && change.action !== "update" && change.action !== "unchanged")) {
      return false;
    }
    transfers.push({
      name,
      action: change.action,
      canonical,
      ...(textValue(change.id) ? { definitionId: textValue(change.id)! } : {})
    });
  }
  const results = await verifyGraphDrafts(client, flow, transfers);
  return results.every((result) => result.verified);
}

/** Keep terminal output small: only graph size is shown, never the whole draft. */
export function sanitizeBpmFlowGraphOutput(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeBpmFlowGraphOutput);
  if (!isRecord(value)) return value;
  const result: RecordValue = {};
  for (const [key, child] of Object.entries(value)) {
    if ((key === "before" || key === "desired") && isRecord(child)) {
      const sanitized = { ...child };
      if (typeof sanitized.graph === "string") {
        sanitized.graph = summarizeGraph(sanitized.graph);
      }
      result[key] = sanitizeBpmFlowGraphOutput(sanitized);
      continue;
    }
    result[key] = sanitizeBpmFlowGraphOutput(child);
  }
  return result;
}

function designJson(design: ResourceRecord | null, message: string): string {
  const defJson = design?.defJson;
  if (typeof defJson !== "string" || defJson.trim() === "") {
    throw new RecordMappingError([{
      resource: "defFlowVersion",
      field: "defJson",
      reason: "invalid",
      message
    }]);
  }
  return defJson;
}

function blockedChange(
  key: string,
  blockingIssues: BlockingIssue[],
  missingDependencies: MissingDependency[] = [],
  before: RecordValue | null = null
): ResourcePlanChange {
  return {
    key,
    action: "blocked",
    changedFields: [],
    before,
    desired: null,
    ...(blockingIssues.length > 0 ? { blockingIssues } : {}),
    ...(missingDependencies.length > 0 ? { missingDependencies } : {})
  };
}

function dependency(resource: string, value: string, matches: number): MissingDependency {
  return {
    resource,
    identityField: "code",
    value,
    reason: matches > 1 ? "ambiguous" : "missing"
  };
}

function summarizeGraph(graph: string): RecordValue {
  let nodes = 0;
  try {
    const parsed = JSON.parse(graph) as unknown;
    if (isRecord(parsed) && isRecord(parsed.process) && isRecord(parsed.process.nodes)) {
      nodes = Object.keys(parsed.process.nodes).length;
    }
  } catch {
    nodes = 0;
  }
  return { nodes, chars: graph.length };
}

function requiredMappedText(value: unknown, message: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new RecordMappingError([{
      resource: "bpm-flow-graph",
      field: "graph",
      reason: "invalid",
      message
    }]);
  }
  return value;
}

function requiredField(record: RecordValue, field: string, message: string): string {
  const value = record[field];
  if (typeof value !== "string" || value.trim() === "") throw new CliError(message);
  return value;
}

function textValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function sameText(value: unknown, expected: string): boolean {
  return typeof value === "string" && value.trim() === expected.trim();
}

function dedupeIssues(issues: BlockingIssue[]): BlockingIssue[] {
  const seen = new Set<string>();
  const result: BlockingIssue[] = [];
  for (const item of issues) {
    const key = `${item.code ?? ""}:${item.nodeId ?? ""}:${item.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}
