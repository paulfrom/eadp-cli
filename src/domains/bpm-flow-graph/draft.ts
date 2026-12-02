import { readFile, writeFile } from "node:fs/promises";
import { CliError } from "../../errors.js";
import type { ResourceClient, ResourceRecord } from "../../resource/core/client.js";
import {
  type BlockingIssue,
  type MissingDependency
} from "../../resource/core/errors.js";
import { selectFlow } from "../bpm/selection.js";
import { definitionName } from "./definition.js";
import {
  evaluateGraphDrafts,
  type ConditionExpressionCounts
} from "./evaluation.js";
import { stableStringify, toCanonical } from "./graph.js";
import { graphReferences } from "./references.js";
import { planGraphDraft, readFlowDesign, verifyGraphDrafts } from "./transfer.js";
import { diffCanonicalGraphs, graphSize, type CanonicalGraphDiff, type GraphSize } from "./diff.js";

export const GRAPH_DRAFT_KIND = "eadp.bpm.graph.v1" as const;

export interface GraphDraft {
  name: string;
  graph: ResourceRecord;
}

export interface GraphDraftFile {
  kind: typeof GRAPH_DRAFT_KIND;
  flow: string;
  graphs: GraphDraft[];
}

export type GraphImportAction = "create" | "update" | "unchanged" | "blocked";

export interface GraphImportChange {
  name: string;
  action: GraphImportAction;
  changedFields: string[];
  blockingIssues?: BlockingIssue[];
  designIssues?: BlockingIssue[];
  warnings?: BlockingIssue[];
  missingDependencies?: MissingDependency[];
  /** Designer-compatible server validation counts for this graph. */
  conditionExpressions?: ConditionExpressionCounts;
  /** Canonical string used for comparison and verification. */
  canonical: string;
  /** Design payload for the target environment; only for writable changes. */
  hydrated?: string;
  /** Target definition ID when one already exists. */
  definitionId?: string;
}

export interface GraphImportPlan {
  flow: string;
  changes: GraphImportChange[];
}

export interface GraphValidationEntry {
  name: string;
  nodes: number;
  valid: boolean;
  designValid: boolean;
  blockingIssues: BlockingIssue[];
  designIssues: BlockingIssue[];
  warnings: BlockingIssue[];
  missingDependencies: MissingDependency[];
}

export interface GraphValidationResult {
  flow: string;
  flowTypeFound: boolean;
  valid: boolean;
  designValid: boolean;
  /** Condition fields the target business entity publishes for gateway decisions. */
  conditions: {
    checked: boolean;
    businessEntity?: string;
    propertyCount?: number;
    expressionValidation?: ConditionExpressionCounts;
  };
  graphs: GraphValidationEntry[];
}

/** Read and validate a portable graph file. */
export async function readGraphDraftFile(path: string): Promise<GraphDraftFile> {
  let source: string;
  try {
    source = await readFile(path, "utf8");
  } catch (error) {
    throw new CliError(`读取流程图文件失败：${path}：${errorMessage(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new CliError(`流程图文件不是有效 JSON：${errorMessage(error)}`);
  }
  return parseGraphDraftFile(parsed);
}

export async function writeGraphDraftFile(path: string, file: GraphDraftFile): Promise<void> {
  try {
    await writeFile(path, `${JSON.stringify(file, null, 2)}\n`, "utf8");
  } catch (error) {
    throw new CliError(`写入流程图文件失败：${path}：${errorMessage(error)}`);
  }
}

export function parseGraphDraftFile(value: unknown): GraphDraftFile {
  if (!isRecord(value)) throw new CliError("流程图文件必须是 JSON 对象");
  if (value.kind !== undefined && value.kind !== GRAPH_DRAFT_KIND) {
    throw new CliError(`流程图文件类型不支持：${String(value.kind)}`);
  }
  const flow = typeof value.flow === "string" ? value.flow.trim() : "";
  if (value.defJson !== undefined && value.graph === undefined && !Array.isArray(value.graphs)) {
    throw new CliError(
      "流程图文件使用了 defJson；请使用 bpm graph export 生成的 graph（规范化图），不要直接放设计器原始 defJson"
    );
  }
  const rawGraphs = Array.isArray(value.graphs)
    ? value.graphs
    : Array.isArray(value.items)
      ? value.items
      : value.graph !== undefined
        ? [{ name: value.name, graph: value.graph }]
        : [];
  if (rawGraphs.length === 0) {
    throw new CliError("流程图文件缺少 graphs（或单个 graph）");
  }
  const graphs: GraphDraft[] = [];
  for (const [index, raw] of rawGraphs.entries()) {
    if (!isRecord(raw)) throw new CliError(`流程图文件 graphs[${index}] 不是对象`);
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!name) throw new CliError(`流程图文件 graphs[${index}] 缺少 name（流程定义名称）`);
    const graphValue = raw.graph;
    const graph = normalizeGraphValue(graphValue, index);
    graphs.push({ name, graph });
  }
  return { kind: GRAPH_DRAFT_KIND, flow, graphs };
}

/** Export every design draft of one flow type in portable canonical form. */
export async function exportGraphDrafts(
  client: ResourceClient,
  flowSelector: string,
  options: { allowEmpty?: boolean } = {}
): Promise<GraphDraftFile> {
  const refs = graphReferences(client);
  const [flows, entities] = await Promise.all([refs.flowTypes(), refs.businessEntities()]);
  const flow = selectFlow(flows, entities, flowSelector);
  const code = requiredText(flow.code, "源流程类型缺少 code");
  const flowTypeId = requiredText(flow.id, "源流程类型缺少 ID");
  const definitions = (await refs.flowDefinitions())
    .filter((definition) => definition.flowTypeId === flowTypeId);
  if (definitions.length === 0 && !options.allowEmpty) {
    throw new CliError(
      `流程类型 ${code} 下没有流程图定义，无法导出；请先在 BPM 设计器落稿`,
      1,
      { code: "GRAPH_SOURCE_EMPTY" }
    );
  }
  const graphs: GraphDraft[] = [];
  for (const definition of definitions) {
    const name = requiredText(definition.name, "源流程定义缺少名称");
    const id = requiredText(definition.id, `源流程定义 ${name} 缺少 ID`);
    const design = await readFlowDesign(client, id);
    const defJson = design?.defJson;
    if (typeof defJson !== "string" || defJson.trim() === "") {
      throw new CliError(`流程定义 ${name} 没有设计稿，无法导出`);
    }
    const canonical = await toCanonical(defJson, refs);
    graphs.push({ name, graph: JSON.parse(canonical) as ResourceRecord });
  }
  return { kind: GRAPH_DRAFT_KIND, flow: code, graphs };
}

/** Keep only portable business flow content: nodes, edges, conditions and executors. */
export function trimGraphDraftFile(file: GraphDraftFile): GraphDraftFile {
  return {
    kind: GRAPH_DRAFT_KIND,
    flow: file.flow,
    graphs: file.graphs.map((draft) => {
      const process = isRecord(draft.graph.process) ? draft.graph.process : {};
      const nodes = isRecord(process.nodes) ? process.nodes : {};
      const trimmedNodes: ResourceRecord = {};
      for (const [nodeId, value] of Object.entries(nodes)) {
        if (!isRecord(value)) continue;
        const config = isRecord(value.nodeConfig) ? value.nodeConfig : {};
        const targets = Array.isArray(value.target) ? value.target : [];
        trimmedNodes[nodeId] = {
          id: value.id,
          type: value.type,
          ...(value.nodeType === undefined ? {} : { nodeType: value.nodeType }),
          ...(value.busType === undefined ? {} : { busType: value.busType }),
          name: value.name,
          target: targets.filter(isRecord).map((target) => ({
            ...(target.id === undefined ? {} : { id: target.id }),
            ...(target.edgeId === undefined ? {} : { edgeId: target.edgeId }),
            targetId: target.targetId,
            uel: trimUel(target.uel)
          })),
          nodeConfig: {
            executor: cloneJson(config.executor ?? [])
          }
        };
      }
      return {
        name: draft.name,
        graph: {
          process: {
            startUEL: cloneJson(process.startUEL ?? {}),
            nodes: trimmedNodes
          }
        }
      };
    })
  };
}

function trimUel(value: unknown): unknown {
  const uel = isRecord(value) ? value : {};
  const result: ResourceRecord = {};
  for (const field of ["name", "logicUel", "groovyUel", "agree", "isDefault", "isReverse"]) {
    if (uel[field] !== undefined) result[field] = cloneJson(uel[field]);
  }
  return result;
}

function cloneJson<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
}

export interface GraphDraftDiffEntry extends CanonicalGraphDiff {
  name: string;
  action: "create" | "update" | "unchanged" | "remote-only";
}

/** Read-only canonical diff between a local file and the latest remote drafts. */
export async function diffGraphDrafts(
  client: ResourceClient,
  flowSelector: string,
  file: GraphDraftFile
): Promise<{
  flow: string;
  equal: boolean;
  summary: Record<string, number>;
  graphs: GraphDraftDiffEntry[];
}> {
  const remote = await exportGraphDrafts(client, flowSelector, { allowEmpty: true });
  if (file.flow && !sameText(file.flow, remote.flow)) {
    throw new CliError(`流程图文件属于流程类型 ${file.flow}，与环境流程类型 ${remote.flow} 不一致`, 1, {
      code: "INVALID_ARGUMENT"
    });
  }
  const remoteByName = new Map<string, GraphDraft>();
  for (const draft of remote.graphs) {
    const key = definitionName(draft.name);
    if (remoteByName.has(key)) {
      throw new CliError(`环境中存在同名流程定义，无法唯一比较：${draft.name}`, 1, {
        code: "INVALID_ARGUMENT"
      });
    }
    remoteByName.set(key, draft);
  }
  const graphs: GraphDraftDiffEntry[] = [];
  const localNames = new Set<string>();
  for (const draft of file.graphs) {
    const key = definitionName(draft.name);
    if (localNames.has(key)) throw new CliError(`流程图文件中存在同名流程定义：${draft.name}`);
    localNames.add(key);
    const match = remoteByName.get(key);
    const localCanonical = stableStringify(draft.graph);
    const diff = diffCanonicalGraphs(localCanonical, match ? stableStringify(match.graph) : "{}");
    graphs.push({
      name: draft.name,
      action: !match ? "create" : diff.equal ? "unchanged" : "update",
      ...diff
    });
  }
  for (const draft of remote.graphs) {
    if (localNames.has(definitionName(draft.name))) continue;
    graphs.push({
      name: draft.name,
      action: "remote-only",
      ...diffCanonicalGraphs("{}", stableStringify(draft.graph))
    });
  }
  const summary: Record<string, number> = { create: 0, update: 0, unchanged: 0, "remote-only": 0 };
  for (const entry of graphs) summary[entry.action] = (summary[entry.action] ?? 0) + 1;
  return {
    flow: remote.flow,
    equal: graphs.every((entry) => entry.action === "unchanged"),
    summary,
    graphs
  };
}

export interface GraphValidationOptions {
  /** Treat designer-invalid graphs as validation failures. */
  strict?: boolean;
}

/** Resolve a portable file against one environment without writing anything. */
export async function validateGraphDrafts(
  client: ResourceClient,
  file: GraphDraftFile,
  options: GraphValidationOptions = {}
): Promise<GraphValidationResult> {
  const refs = graphReferences(client);
  const flow = await findFlowType(refs, file.flow);
  const evaluation = await evaluateGraphDrafts(client, refs, flow, file.graphs, {
    checkHydration: true
  });
  const entries: GraphValidationEntry[] = evaluation.graphs.map((graph) => {
    const designValid = graph.designIssues.length === 0;
    return {
      name: graph.name,
      nodes: graph.nodes,
      valid: graph.blockingIssues.length === 0 &&
        graph.missingDependencies.length === 0 &&
        (!options.strict || designValid),
      designValid,
      blockingIssues: graph.blockingIssues,
      designIssues: graph.designIssues,
      warnings: graph.warnings,
      missingDependencies: graph.missingDependencies
    };
  });
  return {
    flow: file.flow,
    flowTypeFound: flow !== undefined,
    valid: flow !== undefined && entries.every((entry) => entry.valid),
    designValid: flow !== undefined && entries.every((entry) => entry.designValid),
    conditions: evaluation.conditions,
    graphs: entries
  };
}

/**
 * Plan an import of a portable file into one environment. `unchanged` entries
 * are compared against the target's latest draft; only create/update entries
 * receive a hydrated payload.
 */
export async function planGraphImport(
  client: ResourceClient,
  flowSelector: string,
  file: GraphDraftFile,
  options: GraphValidationOptions = {}
): Promise<GraphImportPlan> {
  const refs = graphReferences(client);
  const [flows, entities] = await Promise.all([refs.flowTypes(), refs.businessEntities()]);
  const flow = selectTargetFlow(flows, entities, flowSelector);
  const code = requiredText(flow.code, "目标流程类型缺少 code");
  if (file.flow && !sameText(file.flow, code)) {
    throw new CliError(`流程图文件属于流程类型 ${file.flow}，与目标流程类型 ${code} 不一致`);
  }
  const flowTypeId = requiredText(flow.id, "目标流程类型缺少 ID");
  const definitions = (await refs.flowDefinitions())
    .filter((definition) => definition.flowTypeId === flowTypeId);
  const names = new Map<string, number>();
  for (const draft of file.graphs) {
    const name = definitionName(draft.name);
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  for (const [name, count] of names) {
    if (count > 1) throw new CliError(`流程图文件中存在同名流程定义：${name}`);
  }

  const changes: GraphImportChange[] = [];
  const evaluation = await evaluateGraphDrafts(client, refs, flow, file.graphs, {
    designerEdgeGeometry: true
  });
  for (const graph of evaluation.graphs) {
    const { canonical } = graph;
    const blockingIssues = options.strict
      ? [...graph.blockingIssues, ...graph.designIssues]
      : [...graph.blockingIssues];
    const extra = {
      ...(graph.designIssues.length === 0 ? {} : { designIssues: graph.designIssues }),
      ...(graph.warnings.length === 0 ? {} : { warnings: graph.warnings }),
      ...(graph.conditionExpressions === undefined
        ? {}
        : { conditionExpressions: graph.conditionExpressions })
    };
    if (blockingIssues.length > 0) {
      changes.push({
        name: graph.name,
        action: "blocked",
        changedFields: [],
        blockingIssues,
        canonical,
        ...extra
      });
      continue;
    }
    const transfer = await planGraphDraft(client, refs, {
      flow: code,
      flowTypeId,
      definitions,
      name: graph.name,
      canonical
    });
    changes.push({
      name: transfer.name,
      action: transfer.action,
      changedFields: transfer.action === "create" || transfer.action === "update" ? ["graph"] : [],
      canonical,
      ...(transfer.hydrated === undefined ? {} : { hydrated: transfer.hydrated }),
      ...(transfer.definitionId === undefined ? {} : { definitionId: transfer.definitionId }),
      ...(transfer.blockingIssues === undefined ? {} : { blockingIssues: transfer.blockingIssues }),
      ...(transfer.missingDependencies === undefined ? {} : { missingDependencies: transfer.missingDependencies }),
      ...extra
    });
  }
  return { flow: code, changes };
}

export interface GraphVerificationEntry {
  name: string;
  definitionId?: string;
  verified: boolean;
  expected: GraphSize;
  actual: GraphSize;
  differenceCount: number;
  differences: CanonicalGraphDiff["differences"];
  error?: string;
}

export interface GraphVerificationReport {
  verified: boolean;
  readBack: GraphSize;
  graphs: GraphVerificationEntry[];
}

/** Re-read every non-blocked draft and retain detailed evidence on mismatch. */
export async function verifyGraphImport(
  client: ResourceClient,
  plan: GraphImportPlan
): Promise<GraphVerificationReport> {
  const results = await verifyGraphDrafts(client, plan.flow, plan.changes);
  const byName = new Map(results.map((result) => [definitionName(result.name), result]));
  const graphs: GraphVerificationEntry[] = [];
  for (const change of plan.changes) {
    if (change.action === "blocked") continue;
    const result = byName.get(definitionName(change.name))!;
    const entry: GraphVerificationEntry = {
      name: change.name,
      ...(result.definitionId === undefined ? {} : { definitionId: result.definitionId }),
      verified: result.verified,
      expected: graphSize(JSON.parse(change.canonical) as unknown),
      actual: { nodes: 0, edges: 0 },
      differenceCount: 0,
      differences: []
    };
    const actualCanonical = result.actualCanonical ?? "{}";
    entry.actual = graphSize(JSON.parse(actualCanonical) as unknown);
    const diff = diffCanonicalGraphs(change.canonical, actualCanonical);
    entry.differenceCount = diff.differenceCount;
    entry.differences = diff.differences;
    if (result.error) {
      entry.error = result.error;
    } else if (!diff.equal) {
      entry.error = `回读图与本地文件存在 ${diff.differenceCount} 处差异`;
    }
    graphs.push(entry);
  }
  return {
    verified: graphs.every((entry) => entry.verified),
    readBack: graphs.reduce((total, entry) => ({
      nodes: total.nodes + entry.actual.nodes,
      edges: total.edges + entry.actual.edges
    }), { nodes: 0, edges: 0 }),
    graphs
  };
}

export function summarizeImport(plan: GraphImportPlan): Record<string, number> {
  const summary: Record<string, number> = {
    create: 0, update: 0, unchanged: 0, blocked: 0
  };
  for (const change of plan.changes) {
    summary[change.action] = (summary[change.action] ?? 0) + 1;
  }
  return summary;
}

/** Strip graph payloads from terminal output. */
export function sanitizeImportOutput(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeImportOutput);
  if (!isRecord(value)) return value;
  const result: ResourceRecord = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "canonical" || key === "hydrated") continue;
    result[key] = sanitizeImportOutput(child);
  }
  return result;
}

function selectTargetFlow(
  flows: ResourceRecord[],
  entities: ResourceRecord[],
  selector: string
): ResourceRecord {
  try {
    return selectFlow(flows, entities, selector);
  } catch (error) {
    if (error instanceof CliError) {
      throw new CliError(
        `${error.message.replace("源环境", "目标环境")}；请先运行 resource sync bpm 或 bpm-migration 建立流程类型`,
        1,
        { code: error.code }
      );
    }
    throw error;
  }
}

async function findFlowType(
  refs: ReturnType<typeof graphReferences>,
  flowCode: string
): Promise<ResourceRecord | undefined> {  if (!flowCode) return undefined;
  const flows = await refs.flowTypes();
  const matches = flows.filter((flow) => sameText(flow.code, flowCode));
  return matches.length === 1 ? matches[0] : undefined;
}

function normalizeGraphValue(value: unknown, index: number): ResourceRecord {
  if (isRecord(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (isRecord(parsed)) return parsed;
    } catch {
      // Fall through to the explicit error below.
    }
  }
  throw new CliError(`流程图文件 graphs[${index}] 缺少合法的 graph（JSON 对象或字符串）`);
}

function requiredText(value: unknown, message: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new CliError(message);
  return value.trim();
}

function sameText(value: unknown, expected: string): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === expected.trim().toLowerCase();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is ResourceRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
