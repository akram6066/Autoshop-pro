/**
 * Role -> permission map for the platform (super admin) area. Pure and client-safe: UI uses it
 * to hide what a role cannot do, but the AUTHORITY is the server (requirePermission), which
 * reads the role from the database, never from the client.
 */

export const ADMIN_ROLES = [
  "super_admin",
  "support_admin",
  "billing_admin",
  "technical_admin",
] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

export const ADMIN_ROLE_LABELS: Record<AdminRole, string> = {
  super_admin: "Super Admin",
  support_admin: "Support Admin",
  billing_admin: "Billing Admin",
  technical_admin: "Technical Admin",
};

export const PERMISSIONS = [
  "dashboard.view",
  "businesses.view",
  "businesses.manage", // edit, soft-delete, restore
  "businesses.destroy", // permanent deletion
  "users.view",
  "users.manage",
  "users.delete",
  "admins.manage", // grant / change / revoke admin roles
  "billing.view",
  "billing.manage", // subscriptions, plans
  "payments.view",
  "payments.reconcile",
  "support.view",
  "support.manage",
  "system.view", // logs, health
  "system.manage", // clear / prune logs
  "settings.view",
  "settings.manage",
  "audit.view",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const SUPPORT: Permission[] = [
  "dashboard.view",
  "businesses.view",
  "users.view",
  "support.view",
  "support.manage",
  "billing.view",
];

const BILLING: Permission[] = [
  "dashboard.view",
  "businesses.view",
  "users.view",
  "billing.view",
  "billing.manage",
  "payments.view",
  "payments.reconcile",
  "settings.view",
];

const TECHNICAL: Permission[] = [
  "dashboard.view",
  "system.view",
  "system.manage",
  "settings.view",
  "audit.view",
];

export const ROLE_PERMISSIONS: Record<AdminRole, ReadonlySet<Permission>> = {
  super_admin: new Set(PERMISSIONS),
  support_admin: new Set(SUPPORT),
  billing_admin: new Set(BILLING),
  technical_admin: new Set(TECHNICAL),
};

export function isAdminRole(value: unknown): value is AdminRole {
  return (
    typeof value === "string" &&
    (ADMIN_ROLES as readonly string[]).includes(value)
  );
}

export function hasPermission(
  role: AdminRole | null | undefined,
  permission: Permission,
): boolean {
  if (!role) return false;
  return ROLE_PERMISSIONS[role]?.has(permission) ?? false;
}

export function permissionsFor(role: AdminRole): Permission[] {
  return PERMISSIONS.filter((p) => ROLE_PERMISSIONS[role].has(p));
}

/** Plain-language description of each permission, for the roles page. */
export const PERMISSION_LABELS: Record<Permission, string> = {
  "dashboard.view": "View the platform dashboard",
  "businesses.view": "View businesses and their details",
  "businesses.manage": "Edit, suspend, move to trash and restore businesses",
  "businesses.destroy": "Permanently delete businesses",
  "users.view": "View users and their profiles",
  "users.manage": "Suspend and reactivate user accounts",
  "users.delete": "Delete user accounts",
  "admins.manage": "Grant, change and revoke administrator roles",
  "billing.view": "View subscriptions and plans",
  "billing.manage": "Change subscriptions, trials and plans",
  "payments.view": "View payments",
  "payments.reconcile": "Reconcile payments",
  "support.view": "View support tickets and inquiries",
  "support.manage": "Update, assign and reply to support tickets",
  "system.view": "View system logs and health",
  "system.manage": "Clear and prune logs",
  "settings.view": "View platform settings",
  "settings.manage": "Change platform settings",
  "audit.view": "View the audit trail",
};
