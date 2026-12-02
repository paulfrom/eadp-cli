import { CliError, errorMessage } from "../../errors.js";
import type { ResourceClient, ResourceRecord } from "../../resource/core/client.js";
import {
  DependencyResolutionError,
  RecordMappingError,
  type BlockingIssue,
  type MissingDependency
} from "../../resource/core/errors.js";
import { inspectCanonicalGraph } from "./analysis.js";
import {
  analyzeGraphConditions,
  analyzeRemoteGraphConditions,
  readConditionProperties,
  type ConditionProperty
} from "./conditions.js";
import { withDesignerEdgeGeometry } from "./edge-geometry.js";
import { ConditionExpressionValidationAdapter } from "./expression.js";
import { hydrate, stableStringify } from "./graph.js";
import type { BpmGraphReferences } from "./references.js";

export interface ConditionExpressionCounts {
  attempted: number;
  validated: number;
  failed: number;
}

export interface GraphEvaluationInput {
  name: string;
  graph: ResourceRecord;
}

export interface EvaluatedGraph {
  name: string;
  canonical: string;
  nodes: number;
  blockingIssues: BlockingIssue[];
  designIssues: BlockingIssue[];
  warnings: BlockingIssue[];
  missingDependencies: MissingDependency[];
  conditionExpressions?: ConditionExpressionCounts;
}

export interface GraphEvaluation {
  conditions: {
    checked: boolean;
    businessEntity?: string;
    propertyCount?: number;
    expressionValidation?: ConditionExpressionCounts;
  };
  graphs: EvaluatedGraph[];
}

export interface GraphEvaluationOptions {
  /** Check target references for validation without planning a transfer. */
  checkHydration?: boolean;
  /** Add designer coordinates only for the independent file-import channel. */
  designerEdgeGeometry?: boolean;
}

/**
 * Evaluate every draft with one condition catalog and one operation-scoped
 * expression validator. Callers project the same verdict into validation
 * reports or import plans; strictness is deliberately applied only there.
 */
export async function evaluateGraphDrafts(
  client: ResourceClient,
  refs: BpmGraphReferences,
  flow: ResourceRecord | undefined,
  drafts: readonly GraphEvaluationInput[],
  options: GraphEvaluationOptions = {}
): Promise<GraphEvaluation> {
  const flowTypeId = flow ? requiredText(flow.id, "目标流程类型缺少 ID") : undefined;
  const conditions = await loadFlowConditionProperties(client, refs, flow);
  const expressionValidator = flowTypeId === undefined
    ? undefined
    : new ConditionExpressionValidationAdapter(client, flowTypeId);
  const expressionValidation: ConditionExpressionCounts = {
    attempted: 0,
    validated: 0,
    failed: 0
  };
  const graphs: EvaluatedGraph[] = [];

  for (const draft of drafts) {
    const portable = stableStringify(draft.graph);
    const canonical = options.designerEdgeGeometry
      ? withDesignerEdgeGeometry(portable)
      : portable;
    const verdict = inspectCanonicalGraph(canonical);
    const blockingIssues = [...verdict.blockingIssues];
    const designIssues = [...verdict.designIssues];
    const warnings = [...verdict.warnings];
    const missingDependencies: MissingDependency[] = [];
    let conditionExpressions: ConditionExpressionCounts | undefined;

    if (conditions.warning) warnings.push(conditions.warning);
    if (options.checkHydration && flowTypeId && blockingIssues.length === 0) {
      try {
        await hydrate(canonical, refs, { flowTypeId });
      } catch (error) {
        collectIssues(error, blockingIssues, missingDependencies);
      }
    }
    if (conditions.properties.length > 0) {
      const conditionVerdict = analyzeGraphConditions(canonical, conditions.properties);
      designIssues.push(...conditionVerdict.designIssues);
      warnings.push(...conditionVerdict.warnings);
      if (expressionValidator) {
        const remote = await analyzeRemoteGraphConditions(
          expressionValidator,
          canonical,
          conditions.properties
        );
        designIssues.push(...remote.designIssues);
        warnings.push(...remote.warnings);
        conditionExpressions = {
          attempted: remote.attempted,
          validated: remote.validated,
          failed: remote.failed
        };
        expressionValidation.attempted += remote.attempted;
        expressionValidation.validated += remote.validated;
        expressionValidation.failed += remote.failed;
      }
    }

    graphs.push({
      name: draft.name,
      canonical,
      nodes: nodeCount(canonical),
      blockingIssues,
      designIssues,
      warnings,
      missingDependencies,
      ...(conditionExpressions === undefined ? {} : { conditionExpressions })
    });
  }

  return {
    conditions: {
      checked: conditions.properties.length > 0,
      ...(conditions.businessEntity === undefined
        ? {}
        : { businessEntity: conditions.businessEntity }),
      ...(conditions.properties.length === 0
        ? {}
        : { propertyCount: conditions.properties.length, expressionValidation })
    },
    graphs
  };
}

interface FlowConditionProperties {
  properties: ConditionProperty[];
  businessEntity?: string;
  warning?: BlockingIssue;
}

/**
 * Load the condition fields the target business entity publishes. A failure is
 * reported as a warning so the graph verdict stays visible; the message keeps
 * the original error so nothing is hidden.
 */
async function loadFlowConditionProperties(
  client: ResourceClient,
  refs: BpmGraphReferences,
  flow: ResourceRecord | undefined
): Promise<FlowConditionProperties> {
  if (!flow) return { properties: [] };
  const entityId = typeof flow.businessEntityId === "string"
    ? flow.businessEntityId.trim()
    : "";
  if (entityId === "") {
    return {
      properties: [],
      warning: conditionWarning("目标流程类型未绑定业务实体，无法读取系统判定条件")
    };
  }
  const entities = await refs.businessEntities();
  const entity = entities.find((item) => item.id === entityId);
  const entityCode = typeof entity?.code === "string" ? entity.code.trim() : "";
  if (entityCode === "") {
    return {
      properties: [],
      warning: conditionWarning("目标流程类型的业务实体缺少 code，无法读取系统判定条件")
    };
  }
  try {
    const properties = await readConditionProperties(client, entityCode);
    if (properties.length === 0) {
      return {
        properties,
        businessEntity: entityCode,
        warning: conditionWarning(
          `目标业务实体 ${entityCode} 未发布任何判定条件字段，无法校验网关条件`
        )
      };
    }
    return { properties, businessEntity: entityCode };
  } catch (error) {
    return {
      properties: [],
      businessEntity: entityCode,
      warning: conditionWarning(`读取系统判定条件失败：${errorMessage(error)}`)
    };
  }
}

function conditionWarning(message: string): BlockingIssue {
  return {
    resource: "bpm-flow-graph",
    field: "graph",
    reason: "invalid",
    message,
    code: "CONDITION_CATALOG_UNAVAILABLE",
    severity: "warning",
    scope: "graph",
    fix: "确认目标环境的业务实体已发布条件属性，并检查 conBusinessEntity/getConditionPropertiesExplain 是否可用"
  };
}

function collectIssues(
  error: unknown,
  blockingIssues: BlockingIssue[],
  missingDependencies: MissingDependency[]
): void {
  if (error instanceof DependencyResolutionError) {
    missingDependencies.push(...error.missingDependencies);
    return;
  }
  if (error instanceof RecordMappingError) {
    blockingIssues.push(...error.blockingIssues);
    return;
  }
  if (error instanceof CliError) {
    blockingIssues.push({
      resource: "bpm-flow-graph",
      field: "graph",
      reason: "invalid",
      message: error.message
    });
    return;
  }
  throw error;
}

function nodeCount(canonical: string): number {
  const graph = JSON.parse(canonical) as ResourceRecord;
  const process = isRecord(graph.process) ? graph.process : undefined;
  return process && isRecord(process.nodes) ? Object.keys(process.nodes).length : 0;
}

function requiredText(value: unknown, message: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new CliError(message);
  return value.trim();
}

function isRecord(value: unknown): value is ResourceRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
