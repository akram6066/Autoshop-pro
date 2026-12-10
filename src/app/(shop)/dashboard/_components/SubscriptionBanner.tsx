import Link from "next/link";

interface SubscriptionBannerProps {
  /** false = the paid plan has ended and the shop is on Free limits. */
  subActive: boolean;
  subDays: number;
  bannerUrgent: boolean;
  /** Period ended, paid limits still apply for a few days. */
  inGrace?: boolean;
  planName: string;
  priceKes: number;
  /** Plain-language Free limits, shown when the plan has ended. */
  freeLimitsText: string;
}

export function SubscriptionBanner({
  subActive,
  subDays,
  bannerUrgent,
  inGrace = false,
  planName,
  priceKes,
  freeLimitsText,
}: SubscriptionBannerProps) {
  const bg = !subActive
    ? "var(--color-danger-light)"
    : bannerUrgent
      ? "var(--color-orange-bg)"
      : "var(--color-warning-bg)";

  const border = !subActive
    ? "var(--color-danger)"
    : bannerUrgent
      ? "var(--color-orange-border)"
      : "var(--color-warning-border)";

  const iconBg = !subActive
    ? "var(--color-danger-light)"
    : bannerUrgent
      ? "var(--color-orange-bg)"
      : "var(--color-warning-light)";

  const iconColor = !subActive
    ? "var(--color-danger)"
    : bannerUrgent
      ? "var(--color-orange-text)"
      : "var(--color-warning)";

  const titleColor = !subActive
    ? "var(--color-danger)"
    : bannerUrgent
      ? "var(--color-orange-text)"
      : "var(--color-warning-text-strong)";

  const bodyColor = !subActive
    ? "var(--color-danger-text)"
    : "var(--color-warning-text-strong)";

  const ctaBg = !subActive
    ? "var(--color-danger)"
    : bannerUrgent
      ? "var(--color-orange-text)"
      : "var(--color-warning)";

  return (
    <div
      className="animate-fade-in-up"
      style={{
        display: "flex",
        alignItems: "flex-start",
        flexWrap: "wrap",
        gap: 12,
        padding: "12px 16px",
        borderRadius: 10,
        marginBottom: 24,
        background: bg,
        border: `1px solid ${border}`,
      }}
    >
      {/* Icon */}
      <div
        style={{
          width: 34,
          height: 34,
          borderRadius: 8,
          flexShrink: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: iconBg,
          color: iconColor,
        }}
      >
        {!subActive ? (
          <svg width="16" height="16" fill="none" viewBox="0 0 24 24">
            <path
              d="M12 9v4M12 17h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
            />
          </svg>
        ) : (
          <svg width="16" height="16" fill="none" viewBox="0 0 24 24">
            <circle
              cx="12"
              cy="12"
              r="10"
              stroke="currentColor"
              strokeWidth="1.75"
            />
            <path
              d="M12 6v6l4 2"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
            />
          </svg>
        )}
      </div>

      {/* Text */}
      <div style={{ flex: 1, minWidth: 0 }}>
        <p
          style={{
            fontSize: "0.875rem",
            fontWeight: 600,
            color: titleColor,
            marginBottom: 1,
          }}
        >
          {!subActive
            ? `Your ${planName} plan has ended`
            : inGrace
              ? `Your ${planName} plan has expired. Renew now`
              : `Your ${planName} plan ends in ${subDays} day${subDays !== 1 ? "s" : ""}`}
        </p>
        <p style={{ fontSize: "0.8125rem", color: bodyColor }}>
          {!subActive
            ? `You are on Free limits (${freeLimitsText}). Nothing is deleted, but you can't add beyond them until you renew.`
            : inGrace
              ? `You still have your ${planName} limits for a few days. After that you drop to Free limits (${freeLimitsText}). KES ${priceKes.toLocaleString()}/month via M-Pesa.`
              : `Renew before it ends to keep your ${planName} limits. KES ${priceKes.toLocaleString()}/month via M-Pesa.`}
        </p>
      </div>

      {/* CTA */}
      <Link
        href="/billing"
        style={{
          flexShrink: 0,
          padding: "8px 16px",
          borderRadius: 8,
          fontSize: "0.8125rem",
          fontWeight: 700,
          textDecoration: "none",
          background: ctaBg,
          color: "white",
          whiteSpace: "nowrap",
        }}
      >
        Renew now
      </Link>
    </div>
  );
}
