"use client";

import { useTransition, useState } from "react";
import {
  grantFreeAccess,
  revokeAccess,
  extendTrial,
  activatePlan,
  extendSubscription,
} from "../_actions";
import { GrantFreeModal } from "./GrantFreeModal";
import { ActivatePlanModal } from "./ActivatePlanModal";
import { ExtendSubModal } from "./ExtendSubModal";
import { ExtendTrialModal } from "./ExtendTrialModal";

export interface PaidPlan {
  name: string;
  display_name: string;
  price_kes: number;
}

interface Props {
  userId: string;
  userName: string;
  status: string;
  isAdminOverride: boolean;
  paidPlans: PaidPlan[];
}

export function SubActions({
  userId,
  userName,
  status,
  isAdminOverride,
  paidPlans,
}: Props) {
  const [pending, startTransition] = useTransition();
  const [modal, setModal] = useState<
    "grant" | "extend" | "activate" | "extendSub" | null
  >(null);
  const [notes, setNotes] = useState("");
  const [days, setDays] = useState(30);
  const [months, setMonths] = useState(1);
  const [selectedPlan, setSelectedPlan] = useState(paidPlans[0]?.name ?? "pro");
  const [error, setError] = useState<string | null>(null);

  function runAction(
    fn: () => Promise<{ ok: boolean; error?: string }>,
    clearNotes = false,
  ) {
    setError(null);
    startTransition(async () => {
      try {
        const res = await fn();
        if (res.ok) {
          setModal(null);
          if (clearNotes) setNotes("");
        } else {
          setError(res.error ?? "Action failed.");
        }
      } catch {
        setError("Request failed. Reload the page and try again.");
      }
    });
  }

  function handleGrant() {
    runAction(() => grantFreeAccess(userId, notes), true);
  }

  function handleRevoke() {
    if (
      !confirm(
        `Revoke access for "${userName}"? Their plan will be set to Expired.`,
      )
    )
      return;
    runAction(() => revokeAccess(userId));
  }

  function handleExtend() {
    runAction(() => extendTrial(userId, days));
  }

  function handleActivate() {
    runAction(() => activatePlan(userId, selectedPlan, months));
  }

  function handleExtendSub() {
    runAction(() => extendSubscription(userId, months));
  }

  return (
    <>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {!isAdminOverride && (
          <button
            className="btn btn-sm"
            onClick={() => setModal("grant")}
            disabled={pending}
            style={{
              background: "var(--color-brand-50)",
              color: "var(--color-brand-600)",
              borderColor: "var(--color-brand-200)",
            }}
          >
            Grant Free
          </button>
        )}
        {status === "trial" && (
          <button
            className="btn btn-sm btn-secondary"
            onClick={() => setModal("extend")}
            disabled={pending}
          >
            Extend Trial
          </button>
        )}
        {!isAdminOverride && (
          <button
            className="btn btn-sm"
            onClick={() => {
              setMonths(1);
              setSelectedPlan(paidPlans[0]?.name ?? "pro");
              setModal("activate");
            }}
            disabled={pending}
            style={{
              background: "#ede9fe",
              color: "#6d28d9",
              borderColor: "#c4b5fd",
            }}
          >
            Activate Plan
          </button>
        )}
        {status === "active" && !isAdminOverride && (
          <button
            className="btn btn-sm btn-secondary"
            onClick={() => {
              setMonths(1);
              setModal("extendSub");
            }}
            disabled={pending}
          >
            Extend
          </button>
        )}
        {(isAdminOverride || status === "active") && (
          <button
            className="btn btn-sm"
            onClick={handleRevoke}
            disabled={pending}
            style={{
              background: "var(--color-danger-light)",
              color: "var(--color-danger)",
              borderColor: "#fca5a5",
            }}
          >
            Revoke
          </button>
        )}
      </div>
      {error && (
        <p style={{ fontSize: "0.75rem", color: "#dc2626", marginTop: 4 }}>
          {error}
        </p>
      )}

      {modal === "grant" && (
        <GrantFreeModal
          userName={userName}
          notes={notes}
          pending={pending}
          onNotesChange={setNotes}
          onCancel={() => setModal(null)}
          onGrant={handleGrant}
        />
      )}
      {modal === "activate" && (
        <ActivatePlanModal
          userName={userName}
          plans={paidPlans}
          selectedPlan={selectedPlan}
          months={months}
          pending={pending}
          onPlanChange={setSelectedPlan}
          onMonthsChange={setMonths}
          onCancel={() => setModal(null)}
          onActivate={handleActivate}
        />
      )}
      {modal === "extendSub" && (
        <ExtendSubModal
          userName={userName}
          months={months}
          pending={pending}
          onMonthsChange={setMonths}
          onCancel={() => setModal(null)}
          onExtend={handleExtendSub}
        />
      )}
      {modal === "extend" && (
        <ExtendTrialModal
          userName={userName}
          days={days}
          pending={pending}
          onDaysChange={setDays}
          onCancel={() => setModal(null)}
          onExtend={handleExtend}
        />
      )}
    </>
  );
}
