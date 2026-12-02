import type { ResourceRecord } from "../core/client.js";
import type { ResourcePhaseHooks } from "../core/engine.js";
import type {
  ResourceQueryHandler,
  ResourceQueryHandlerContext
} from "../core/query.js";

/**
 * A special handler may provide a read-only `query` and/or `hooks` that extend
 * phases of the generic engine lifecycle. Compare/sync/write are always
 * executed by the engine; there is no whole-action handler for them.
 */
export interface SpecialResourceHandler extends ResourceQueryHandler {
  query?(context: ResourceQueryHandlerContext): Promise<ResourceRecord[]>;
  hooks?: ResourcePhaseHooks;
  /** Remove domain secrets from any command result before it is printed. */
  sanitizeOutput?(value: unknown): unknown;
}

export type SpecialResourceHandlerEntry = readonly [string, SpecialResourceHandler];

export interface SpecialResourceHandlerRegistry {
  get(name: string): SpecialResourceHandler;
  find(name: string): SpecialResourceHandler | undefined;
  list(): string[];
}
