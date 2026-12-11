"use client";

import { useState } from "react";
import { toast } from "sonner";
import { friendlyError } from "@/lib/api/errors";
import {
  useMemberPermissions,
  useSetMemberPermissions,
} from "@/hooks/usePermissions";
import {
  PERMISSION_INFO,
  PERMISSION_KEYS,
  PERMISSION_PRESETS,
  effectivePermissions,
  matchingPreset,
  type PermissionMap,
  type PermissionKey,
} from "@/lib/permissions";

/**
 * Owner-only editor for what one staff member may do. Presets fill the switches in one
 * click; every switch can then be changed. Nothing is saved until "Save permissions".
 * The database enforces the result; this only edits it.
 */
export function StaffPermissionsEditor({
  shopId,
  userId,
  name,
}: {
  shopId: string;
  userId: string;
  name: string;
}) {
  const { data, isLoading, isError, refetch } = useMemberPermissions(
    shopId,
    true,
  );
  const save = useSetMemberPermissions(shopId);
  const [draft, setDraft] = useState<PermissionMap | null>(null);

  const serverPermissions = data?.find(
    (m) => m.user_id === userId,
  )?.permissions;
  const saved = effectivePermissions(serverPermissions);
  // Only offer what the server reports. A permission added by a newer migration is hidden until
  // the database has it, so the owner is never shown a switch that cannot be saved.
  const known = (k: PermissionKey) =>
    !serverPermissions ||
    Object.keys(serverPermissions).length === 0 ||
    k in serverPermissions;
  const current = draft ?? saved;
  const dirty =
    draft !== null &&
    PERMISSION_KEYS.some((k) => known(k) && draft[k] !== saved[k]);
  const preset = matchingPreset(current);

  if (isLoading) {
    return (
      <p className="text-sm" style={{ color: "var(--color-ink-tertiary)" }}>
        Loading permissions…
      </p>
    );
  }
  if (isError) {
    return (
      <p className="text-sm" style={{ color: "var(--color-danger-text)" }}>
        Could not load permissions.{" "}
        <button
          type="button"
          className="underline"
          onClick={() => void refetch()}
        >
          Try again
        </button>
      </p>
    );
  }

  async function onSave() {
    if (!draft) return;
    try {
      await save.mutateAsync({ userId, permissions: draft });
      setDraft(null);
      toast.success(`Permissions updated for ${name}`);
    } catch (e) {
      toast.error(friendlyError(e));
    }
  }

  return (
    <div className="space-y-3">
      <div>
        <h4 className="text-sm font-medium">What {name} can do</h4>
        <p
          className="text-xs mt-0.5"
          style={{ color: "var(--color-ink-tertiary)" }}
        >
          Staff can always sell and look up stock. Choose what else they may do.
          Managing the team, shop settings and billing always stay with owners.
        </p>
      </div>

      <div className="flex flex-wrap gap-2" role="group" aria-label="Presets">
        {PERMISSION_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            title={p.description}
            aria-pressed={preset === p.id}
            onClick={() => setDraft({ ...p.permissions })}
            className={`btn btn-sm ${preset === p.id ? "btn-primary" : "btn-secondary"}`}
          >
            {p.label}
          </button>
        ))}
        {preset === null && (
          <span
            className="text-xs self-center"
            style={{ color: "var(--color-ink-tertiary)" }}
          >
            Custom
          </span>
        )}
      </div>

      <ul
        className="divide-y rounded-lg border"
        style={{ borderColor: "var(--color-border)" }}
      >
        {PERMISSION_INFO.filter((p) => known(p.key)).map((p) => (
          <li
            key={p.key}
            className="flex items-start justify-between gap-3 p-3"
          >
            <label
              htmlFor={`perm-${userId}-${p.key}`}
              className="min-w-0 flex-1 cursor-pointer"
            >
              <span className="block text-sm font-medium">{p.label}</span>
              <span
                className="block text-xs"
                style={{ color: "var(--color-ink-tertiary)" }}
              >
                {p.description}
              </span>
            </label>
            <input
              id={`perm-${userId}-${p.key}`}
              type="checkbox"
              role="switch"
              className="mt-1 h-5 w-5 shrink-0 cursor-pointer"
              checked={current[p.key]}
              onChange={(e) =>
                setDraft({ ...current, [p.key]: e.target.checked })
              }
              disabled={save.isPending}
            />
          </li>
        ))}
      </ul>

      <div className="flex gap-2">
        <button
          type="button"
          className="btn btn-secondary btn-sm flex-1"
          disabled={!dirty || save.isPending}
          onClick={() => setDraft(null)}
        >
          Reset
        </button>
        <button
          type="button"
          className="btn btn-primary btn-sm flex-1"
          disabled={!dirty || save.isPending}
          onClick={() => void onSave()}
        >
          {save.isPending ? "Saving…" : "Save permissions"}
        </button>
      </div>
    </div>
  );
}
