import { resolveEnvironment } from "../../config/resolve.js";
import { ConfigStore } from "../../config/store.js";
import { CliError } from "../../errors.js";
import { assertTenantScope } from "../../tenant.js";
import { PermissionClient, type PermissionRecord } from "./client.js";
import {
  findRecordByCode,
  recordId,
  recordOperation,
  selectRecord
} from "./service.js";

export type ApplyRoleAction = "create" | "update" | "unchanged";

export type ApplyRoleResultKind =
  | "eadp.permission.functional.apply-role.v1"
  | "eadp.permission.data.apply-role.v1";

export interface ApplyRoleInputBase {
  roleCode: string;
  roleName: string;
  group: string;
  ignoreParent?: boolean | undefined;
  apply?: boolean | undefined;
  env?: string | undefined;
  timeoutMs?: number | undefined;
}

export type ApplyPermissionRoleInput =
  | (ApplyRoleInputBase & { roleKind: "functional"; roleType: string })
  | (ApplyRoleInputBase & { roleKind: "data" });

export interface ApplyRolePreviewResult {
  kind: ApplyRoleResultKind;
  environment: string;
  applied: false;
  action: ApplyRoleAction;
  changedFields: string[];
  group: PermissionRecord;
  before: PermissionRecord | null;
  desired: PermissionRecord;
  verified: boolean;
}

export interface ApplyRoleAppliedResult {
  kind: ApplyRoleResultKind;
  environment: string;
  applied: true;
  action: "create" | "update";
  changedFields: string[];
  group: PermissionRecord;
  before: PermissionRecord | null;
  saved: PermissionRecord;
  operationId?: string;
  verified: true;
  verifiedRole: PermissionRecord;
}

export type ApplyPermissionRoleResult =
  | ApplyRolePreviewResult
  | ApplyRoleAppliedResult;

interface RoleApplySpec {
  kind: ApplyRoleResultKind;
  command: string;
  resource: "featureRole" | "dataRole";
  groupLabel: string;
  roleLabel: string;
  groupIdField: "featureRoleGroupId" | "dataRoleGroupId";
  trackedFields: readonly string[];
  loadCatalog(client: PermissionClient): Promise<{
    groups: PermissionRecord[];
    roles: PermissionRecord[];
  }>;
  findVerifiedRole(
    client: PermissionClient,
    roleCode: string
  ): Promise<PermissionRecord | undefined>;
}

const ROLE_APPLY_SPECS: Record<ApplyPermissionRoleInput["roleKind"], RoleApplySpec> = {
  functional: {
    kind: "eadp.permission.functional.apply-role.v1",
    command: "eadp permission apply functional-role",
    resource: "featureRole",
    groupLabel: "功能角色组",
    roleLabel: "功能角色",
    groupIdField: "featureRoleGroupId",
    trackedFields: ["code", "name", "featureRoleGroupId", "roleType", "ignoreParent"],
    async loadCatalog(client) {
      const [groups, roles] = await Promise.all([
        client.findAll("featureRoleGroup"),
        client.findByPage("featureRole")
      ]);
      return { groups, roles };
    },
    async findVerifiedRole(client, roleCode) {
      return (await client.findFeatureRoleByCode(roleCode)) ?? undefined;
    }
  },
  data: {
    kind: "eadp.permission.data.apply-role.v1",
    command: "eadp permission apply data-role",
    resource: "dataRole",
    groupLabel: "数据角色组",
    roleLabel: "数据角色",
    groupIdField: "dataRoleGroupId",
    trackedFields: ["code", "name", "dataRoleGroupId", "ignoreParent"],
    async loadCatalog(client) {
      const groups = await client.findAll("dataRoleGroup");
      const roles = await client.findDataRoles(groups);
      return { groups, roles };
    },
    async findVerifiedRole(client, roleCode) {
      return findRecordByCode(await client.findDataRoles(), roleCode);
    }
  }
};

/**
 * Preview or apply an idempotent create/update for a functional or data role,
 * recording rollback metadata only on creation and verifying persisted state.
 */
export async function applyPermissionRole(
  store: ConfigStore,
  input: ApplyPermissionRoleInput
): Promise<ApplyPermissionRoleResult> {
  const resolved = resolveEnvironment(await store.load(), input.env);
  assertTenantScope(resolved.config.tenantCode, "non-global", resolved.name);
  const environment = resolved.name;
  const tenantCode = resolved.config.tenantCode!;
  const client = new PermissionClient({
    baseUrl: resolved.config.baseUrl,
    token: resolved.token,
    authorization: resolved.authorization,
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs })
  });

  const spec = ROLE_APPLY_SPECS[input.roleKind];
  const { groups, roles } = await spec.loadCatalog(client);
  const group = selectRecord(groups, input.group, spec.groupLabel);
  const existing = findRecordByCode(roles, input.roleCode);
  const desired: PermissionRecord = {
    ...(existing ?? {}),
    code: input.roleCode,
    name: input.roleName,
    [spec.groupIdField]: recordId(group, spec.groupLabel),
    ...(input.roleKind === "functional" ? { roleType: input.roleType } : {}),
    ignoreParent: input.ignoreParent ?? existing?.ignoreParent ?? false,
    tenantCode
  };
  const changedFields = diffRoleFields(spec.trackedFields, existing, desired);
  const action: ApplyRoleAction =
    existing === undefined
      ? "create"
      : changedFields.length > 0
        ? "update"
        : "unchanged";

  if (!input.apply || action === "unchanged") {
    return {
      kind: spec.kind,
      environment,
      applied: false,
      action,
      changedFields,
      group,
      before: existing ?? null,
      desired,
      verified: action === "unchanged"
    };
  }

  const saved = await client.save(spec.resource, desired);
  const operationId =
    action === "create"
      ? await recordOperation(store, environment, spec.command, {
          type: "create-entity",
          service: "sei-basic",
          resource: spec.resource,
          entityId: recordId(saved, spec.roleLabel),
          expected: desired,
          deleteMethod: "DELETE"
        })
      : undefined;
  const verifiedRole = await spec.findVerifiedRole(client, input.roleCode);
  const verified =
    verifiedRole !== undefined &&
    diffRoleFields(spec.trackedFields, verifiedRole, desired).length === 0;
  if (!verified) {
    throw new CliError(`${spec.roleLabel}写入后回查失败：${input.roleCode}`);
  }
  return {
    kind: spec.kind,
    environment,
    applied: true,
    action,
    changedFields,
    group,
    before: existing ?? null,
    saved,
    ...(operationId ? { operationId } : {}),
    verified: true,
    verifiedRole
  };
}

function diffRoleFields(
  fields: readonly string[],
  before: PermissionRecord | undefined,
  desired: PermissionRecord
): string[] {
  const checkedFields = [
    ...fields,
    ...(desired.tenantCode === undefined ? [] : ["tenantCode"])
  ];
  if (!before) {
    return checkedFields;
  }
  return checkedFields.filter((field) => before[field] !== desired[field]);
}
