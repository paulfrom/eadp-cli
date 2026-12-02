import { CliError, errorMessage } from "../../errors.js";
import type { OperationRecorder } from "../../operations/recorder.js";
import { isRecord, type ResourceClient, type ResourceRecord } from "../../resource/core/client.js";
import {
  DependencyResolutionError,
  RecordMappingError,
  type BlockingIssue,
  type MissingDependency
} from "../../resource/core/errors.js";
import { hydrate, toCanonical } from "./graph.js";
import { definitionsNamed } from "./definition.js";
import { graphReferences, type BpmGraphReferences } from "./references.js";
import { mapGraphServerError } from "./server-errors.js";

export type GraphTransferAction = "create" | "update" | "unchanged" | "blocked";

export interface GraphTransferChange {
  name: string;
  action: GraphTransferAction;
  canonical: string;
  hydrated?: string;
  definitionId?: string;
  blockingIssues?: BlockingIssue[];
  missingDependencies?: MissingDependency[];
}

export interface PlannedGraphTransfer extends GraphTransferChange {
  beforeGraph: string | null;
}

export interface GraphTransferVerification {
  name: string;
  definitionId?: string;
  verified: boolean;
  actualCanonical?: string;
  error?: string;
}

/** Plan one canonical graph against the target's exact definition name. */
export async function planGraphDraft(
  client: ResourceClient,
  refs: BpmGraphReferences,
  options: {
    flow: string;
    flowTypeId: string;
    definitions: ResourceRecord[];
    name: string;
    canonical: string;
  }
): Promise<PlannedGraphTransfer> {
  const matches = definitionsNamed(options.definitions, options.name);
  if (matches.length > 1) {
    return {
      name: options.name,
      action: "blocked",
      canonical: options.canonical,
      beforeGraph: null,
      blockingIssues: [{
        resource: "defFlowDefinition",
        field: "name",
        reason: "ambiguous",
        value: options.name,
        message: `目标流程类型 ${options.flow} 下存在同名流程定义：${options.name}`
      }]
    };
  }

  const existing = matches[0];
  const definitionId = existing ? requiredText(existing.id, `目标流程定义 ${options.name} 缺少 ID`) : undefined;
  const beforeGraph = existing
    ? await readCanonicalGraphDraft(client, refs, existing)
    : null;
  if (beforeGraph === options.canonical) {
    return {
      name: options.name,
      action: "unchanged",
      canonical: options.canonical,
      beforeGraph,
      ...(definitionId === undefined ? {} : { definitionId })
    };
  }

  const blockingIssues: BlockingIssue[] = [];
  const missingDependencies: MissingDependency[] = [];
  let hydrated: string | undefined;
  try {
    hydrated = await hydrate(options.canonical, refs, {
      flowTypeId: options.flowTypeId,
      ...(existing ? { targetDefinition: existing } : {})
    });
  } catch (error) {
    collectPlanningIssues(error, blockingIssues, missingDependencies);
  }
  if (!hydrated) {
    return {
      name: options.name,
      action: "blocked",
      canonical: options.canonical,
      beforeGraph,
      ...(definitionId === undefined ? {} : { definitionId }),
      ...(blockingIssues.length === 0 ? {} : { blockingIssues }),
      ...(missingDependencies.length === 0 ? {} : { missingDependencies })
    };
  }
  return {
    name: options.name,
    action: existing ? "update" : "create",
    canonical: options.canonical,
    hydrated,
    beforeGraph,
    ...(definitionId === undefined ? {} : { definitionId })
  };
}

/** Write only draft versions and record newly created definitions for rollback. */
export async function writeGraphDrafts(
  client: ResourceClient,
  flow: string,
  changes: GraphTransferChange[],
  recorder?: OperationRecorder
): Promise<void> {
  const refs = graphReferences(client);
  for (const change of changes) {
    if (change.action !== "create" && change.action !== "update") continue;
    const targetFlow = await resolveTargetFlowType(refs, flow);
    const flowTypeId = requiredText(targetFlow.id, "目标流程类型缺少 ID");
    const targetDefinition = change.action === "update"
      ? await findTargetDefinition(refs, flowTypeId, change.name)
      : undefined;
    if (change.action === "update" && !targetDefinition) {
      throw new CliError(`目标流程定义 ${flow}/${change.name} 不存在，不能执行更新`);
    }
    const defJson = await hydrate(change.canonical, refs, {
      flowTypeId,
      ...(targetDefinition ? { targetDefinition } : {})
    });
    let saved: unknown;
    try {
      saved = await client.invoke("defFlowVersion/saveOrDeploy", "POST", {
        defJson,
        deploy: false
      });
    } catch (error) {
      throw mapGraphServerError(error, change);
    }
    if (!isRecord(saved)) throw new CliError("defFlowVersion/saveOrDeploy 返回格式无效");
    const definitionId = requiredText(
      saved.flowDefinitionId,
      "defFlowVersion/saveOrDeploy 未返回 flowDefinitionId"
    );
    change.definitionId = definitionId;
    change.hydrated = defJson;
    refs.invalidateFlowDefinitions();
    if (change.action === "create" && recorder) {
      await recorder.recordAction({
        type: "create-entity",
        service: "sei-bpm",
        resource: "defFlowDefinition",
        entityId: definitionId,
        expected: { id: definitionId, name: change.name, flowTypeId },
        deleteMethod: "DELETE",
        remove: {
          path: "defFlowDefinition/delete/{id}",
          method: "DELETE",
          idField: "id",
          idPlacement: "path"
        },
        tenantPolicy: "non-global"
      });
    }
  }
}

/** Re-read every non-blocked graph and retain each draft's independent result. */
export async function verifyGraphDrafts(
  client: ResourceClient,
  flow: string,
  changes: GraphTransferChange[]
): Promise<GraphTransferVerification[]> {
  const refs = graphReferences(client);
  const results: GraphTransferVerification[] = [];
  for (const change of changes) {
    if (change.action === "blocked") continue;
    const result: GraphTransferVerification = {
      name: change.name,
      ...(change.definitionId === undefined ? {} : { definitionId: change.definitionId }),
      verified: false
    };
    try {
      let definitionId = change.definitionId;
      if (!definitionId) {
        const targetFlow = await resolveTargetFlowType(refs, flow);
        const flowTypeId = requiredText(targetFlow.id, "目标流程类型缺少 ID");
        const definition = await findTargetDefinition(refs, flowTypeId, change.name);
        if (!definition) throw new CliError(`目标流程定义 ${flow}/${change.name} 不存在，无法回读`);
        definitionId = requiredText(definition.id, `目标流程定义 ${change.name} 缺少 ID`);
        result.definitionId = definitionId;
      }
      const design = await readFlowDesign(client, definitionId);
      const defJson = design?.defJson;
      if (typeof defJson !== "string" || defJson.trim() === "") {
        throw new CliError("回读结果没有 defJson 设计稿");
      }
      result.actualCanonical = await canonicalizeTarget(defJson, refs);
      result.verified = result.actualCanonical === change.canonical;
    } catch (error) {
      result.error = errorMessage(error);
    }
    results.push(result);
  }
  return results;
}

export async function readCanonicalGraphDraft(
  client: ResourceClient,
  refs: BpmGraphReferences,
  definition: ResourceRecord
): Promise<string | null> {
  const definitionId = textValue(definition.id);
  if (!definitionId) return null;
  const design = await readFlowDesign(client, definitionId);
  const defJson = design?.defJson;
  if (typeof defJson !== "string" || defJson.trim() === "") return null;
  return canonicalizeTarget(defJson, refs);
}

export async function readFlowDesign(
  client: ResourceClient,
  definitionId: string
): Promise<ResourceRecord | null> {
  const data = await client.invoke("defFlowVersion/getFlowDesign", "POST", {
    flowDefinitionId: definitionId,
    versionCode: -1
  });
  if (data === null || data === undefined) return null;
  if (!isRecord(data)) throw new CliError("defFlowVersion/getFlowDesign 返回格式无效");
  return data;
}

async function canonicalizeTarget(defJson: string, refs: BpmGraphReferences): Promise<string> {
  try {
    return await toCanonical(defJson, refs);
  } catch (error) {
    if (error instanceof RecordMappingError || error instanceof DependencyResolutionError) {
      return defJson;
    }
    throw error;
  }
}

async function resolveTargetFlowType(
  refs: BpmGraphReferences,
  flowCode: string
): Promise<ResourceRecord> {
  const matches = (await refs.flowTypes()).filter((flow) => sameText(flow.code, flowCode));
  if (matches.length !== 1) {
    throw new CliError(`目标环境流程类型 ${flowCode} ${matches.length === 0 ? "不存在" : "不唯一"}`);
  }
  return matches[0]!;
}

async function findTargetDefinition(
  refs: BpmGraphReferences,
  flowTypeId: string,
  name: string
): Promise<ResourceRecord | undefined> {
  const definitions = (await refs.flowDefinitions())
    .filter((definition) => definition.flowTypeId === flowTypeId);
  const matches = definitionsNamed(definitions, name);
  if (matches.length > 1) throw new CliError(`目标流程定义 ${name} 不唯一`);
  return matches[0];
}

function collectPlanningIssues(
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

function requiredText(value: unknown, message: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new CliError(message);
  return value.trim();
}

function textValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function sameText(value: unknown, expected: string): boolean {
  return typeof value === "string" && value.trim() === expected.trim();
}

