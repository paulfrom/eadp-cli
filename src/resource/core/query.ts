import { CliError } from "../../errors.js";
import type {
  ContractQueryOptions,
  ResourceClient,
  ResourceFilter,
  ResourceRecord
} from "./client.js";
import type { ResourceContract } from "./contracts.js";

export type ResourceQueryCountMode = "none" | "count" | "summary";

export interface ResourceQueryResult {
  kind: "eadp.resource.query.v1";
  resource: string;
  environment: string;
  items: ResourceRecord[];
  total: number;
}

export interface ResourceCountResult {
  kind: "eadp.resource.count.v1";
  resource: string;
  environment: string;
  count: number;
}

export interface ResourceSummaryResult {
  kind: "eadp.resource.summary.v1";
  resource: string;
  environment: string;
  count: number;
  summaryInfo: unknown;
}

export type ResourceQueryOutput =
  | ResourceQueryResult
  | ResourceCountResult
  | ResourceSummaryResult;

export interface ResourceQueryOptions extends ContractQueryOptions {
  countMode?: ResourceQueryCountMode;
}

export interface ResourceQueryHandlerContext {
  client: ResourceClient;
  contract: ResourceContract;
  filters: ResourceFilter[];
  quick?: string;
}

export interface ResourceQueryHandler {
  query?(context: ResourceQueryHandlerContext): Promise<ResourceRecord[]>;
  sanitizeOutput?(value: unknown): unknown;
}

export interface ResourceQueryHandlerRegistry {
  get(name: string): ResourceQueryHandler;
  find(name: string): ResourceQueryHandler | undefined;
}

export async function executeResourceQuery(
  contract: ResourceContract,
  client: ResourceClient,
  environment: string,
  options: ResourceQueryOptions & { countMode: "count" },
  handlers?: ResourceQueryHandlerRegistry
): Promise<ResourceCountResult>;
export async function executeResourceQuery(
  contract: ResourceContract,
  client: ResourceClient,
  environment: string,
  options: ResourceQueryOptions & { countMode: "summary" },
  handlers?: ResourceQueryHandlerRegistry
): Promise<ResourceSummaryResult>;
export async function executeResourceQuery(
  contract: ResourceContract,
  client: ResourceClient,
  environment: string,
  options?: ResourceQueryOptions & { countMode?: "none" },
  handlers?: ResourceQueryHandlerRegistry
): Promise<ResourceQueryResult>;
export async function executeResourceQuery(
  contract: ResourceContract,
  client: ResourceClient,
  environment: string,
  options?: ResourceQueryOptions,
  handlers?: ResourceQueryHandlerRegistry
): Promise<ResourceQueryOutput>;
export async function executeResourceQuery(
  contract: ResourceContract,
  client: ResourceClient,
  environment: string,
  options: ResourceQueryOptions = {},
  handlers?: ResourceQueryHandlerRegistry
): Promise<ResourceQueryOutput> {
  if (!contract.capabilities.includes("query")) {
    throw new CliError(`资源 ${contract.id} 未声明 query 能力`, 1, {
      code: "CAPABILITY_MISSING",
      candidates: contract.capabilities,
      requiredInput: "action"
    });
  }
  const countMode: ResourceQueryCountMode = options.countMode ?? "none";
  const handler = resolveQueryHandler(contract, handlers);
  const queryOptions: ContractQueryOptions = {
    ...(options.filters === undefined ? {} : { filters: options.filters }),
    ...(options.quickSearchValue === undefined ? {} : { quickSearchValue: options.quickSearchValue }),
    ...(options.quickSearchProperties === undefined ? {} : { quickSearchProperties: options.quickSearchProperties })
  };

  if (countMode !== "none") {
    if (handler && contract.read !== "paged") {
      const items = await handler.query!({
        client,
        contract,
        filters: options.filters ?? [],
        ...(options.quickSearchValue === undefined ? {} : { quick: options.quickSearchValue })
      });
      return countMode === "count"
        ? {
            kind: "eadp.resource.count.v1",
            resource: contract.id,
            environment,
            count: items.length
          }
        : {
            kind: "eadp.resource.summary.v1",
            resource: contract.id,
            environment,
            count: items.length,
            summaryInfo: null
          };
    }
    const counted = await client.countContract(contract, queryOptions);
    return countMode === "count"
      ? {
          kind: "eadp.resource.count.v1",
          resource: contract.id,
          environment,
          count: counted.count
        }
      : {
          kind: "eadp.resource.summary.v1",
          resource: contract.id,
          environment,
          count: counted.count,
          summaryInfo: counted.summaryInfo
        };
  }

  const rawItems = handler
    ? await handler.query!({
        client,
        contract,
        filters: options.filters ?? [],
        ...(options.quickSearchValue === undefined ? {} : { quick: options.quickSearchValue })
      })
    : await client.queryContract(contract, queryOptions);
  const items = handler?.sanitizeOutput
    ? sanitizeItems(handler.sanitizeOutput, rawItems)
    : rawItems;

  return {
    kind: "eadp.resource.query.v1",
    resource: contract.id,
    environment,
    items,
    total: items.length
  };
}

function resolveQueryHandler(
  contract: ResourceContract,
  handlers?: ResourceQueryHandlerRegistry
): ResourceQueryHandler | undefined {
  if (!contract.handler) return undefined;
  const handler = handlers?.get(contract.handler);
  if (!handler || typeof handler.query !== "function") {
    throw new CliError(`资源 ${contract.id} 的 query 处理器未注册`);
  }
  return handler;
}

function sanitizeItems(
  sanitizeOutput: (value: unknown) => unknown,
  items: ResourceRecord[]
): ResourceRecord[] {
  const sanitized = sanitizeOutput(items);
  if (!Array.isArray(sanitized)) {
    throw new CliError("资源输出脱敏结果必须是数组");
  }
  return sanitized as ResourceRecord[];
}
