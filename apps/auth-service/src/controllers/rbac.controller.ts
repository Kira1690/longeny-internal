import { BadRequestError } from '@longeny/errors';
import { uuidSchema } from '@longeny/validators';
import { z } from 'zod';
import { createAuditLog } from '../services/audit.service.js';
import {
  assignUserRoles,
  createRole,
  getRolePermissions,
  getUserRoles,
  listRoles,
  updateRolePermissions,
} from '../services/rbac.service.js';

function getIp(request: Request): string {
  return (
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    request.headers.get('X-Real-IP') ||
    'unknown'
  );
}

/**
 * Path ids and body ids reach uuid columns. These routes declare no body schema, so a malformed
 * value used to fail inside Postgres (or on `undefined.map`) and surface as a 500; each is a 400.
 */
function assertUuid(value: string, name: string): void {
  if (!uuidSchema.safeParse(value).success) throw new BadRequestError(`${name} must be a UUID`);
}
const uuidList = z.array(uuidSchema);
const createRoleBody = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().max(500).optional(),
});
function parseBody<T>(schema: z.ZodType<T>, body: unknown, what: string): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new BadRequestError(`Invalid ${what}`, 'VALIDATION_ERROR', {
      errors: parsed.error.flatten().fieldErrors,
    });
  }
  return parsed.data;
}

export async function handleListRoles() {
  const roles = await listRoles();

  return {
    success: true,
    data: roles,
    meta: { timestamp: new Date().toISOString() },
  };
}

export async function handleCreateRole({ body, request, store, set }: any) {
  const adminId = store.userId as string;
  const ip = getIp(request);

  const input = parseBody(createRoleBody, body, 'role');
  const role = await createRole(input.name, input.description);

  await createAuditLog({
    credentialId: adminId,
    eventType: 'rbac.role.created',
    ipAddress: ip,
    action: 'create_role',
    result: 'success',
    purpose: 'rbac_management',
    resourceType: 'role',
    resourceId: role.id,
    metadata: { roleName: input.name },
  });

  set.status = 201;
  return {
    success: true,
    data: role,
    meta: { timestamp: new Date().toISOString() },
  };
}

export async function handleGetRolePermissions({ params }: any) {
  const roleId = params.id;
  assertUuid(roleId, 'Role id');
  const data = await getRolePermissions(roleId);

  return {
    success: true,
    data,
    meta: { timestamp: new Date().toISOString() },
  };
}

export async function handleUpdateRolePermissions({ params, body, request, store }: any) {
  const roleId = params.id;
  const adminId = store.userId as string;
  const ip = getIp(request);

  assertUuid(roleId, 'Role id');
  const { permissionIds } = parseBody(
    z.object({ permissionIds: uuidList }),
    body,
    'permission list',
  );
  const data = await updateRolePermissions(roleId, permissionIds);

  await createAuditLog({
    credentialId: adminId,
    eventType: 'rbac.role.permissions.updated',
    ipAddress: ip,
    action: 'update_role_permissions',
    result: 'success',
    purpose: 'rbac_management',
    resourceType: 'role',
    resourceId: roleId,
    metadata: { permissionIds },
  });

  return {
    success: true,
    data,
    meta: { timestamp: new Date().toISOString() },
  };
}

export async function handleGetUserRoles({ params }: any) {
  const userId = params.userId;
  assertUuid(userId, 'User id');
  const roles = await getUserRoles(userId);

  return {
    success: true,
    data: roles,
    meta: { timestamp: new Date().toISOString() },
  };
}

export async function handleAssignUserRoles({ params, body, request, store }: any) {
  const userId = params.userId;
  const adminId = store.userId as string;
  const ip = getIp(request);

  assertUuid(userId, 'User id');
  const { roleIds } = parseBody(z.object({ roleIds: uuidList }), body, 'role list');
  const roles = await assignUserRoles(userId, roleIds, adminId);

  await createAuditLog({
    credentialId: adminId,
    eventType: 'rbac.user.roles.assigned',
    ipAddress: ip,
    action: 'assign_user_roles',
    result: 'success',
    purpose: 'rbac_management',
    resourceType: 'credential',
    resourceId: userId,
    metadata: { roleIds, targetUserId: userId },
  });

  return {
    success: true,
    data: roles,
    meta: { timestamp: new Date().toISOString() },
  };
}
