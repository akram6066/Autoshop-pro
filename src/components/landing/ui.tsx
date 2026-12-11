import type { ComponentType, ReactNode } from "react";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import Container from "./Container";

/**
 * Landing design system.
 * Type scale: eyebrow 12 / body 15-18 / h3 17-24 / h2 28-40 / h1 36-56.
 * Spacing: sections py-16 → py-24. Radii: lg (cards), xl (hero frames), full (badges).
 * Colors come from the tokens in tokens.css (brand-*, surface-*, ink-*).
 */

export type IconType = ComponentType<{
  size?: number;
  className?: string;
  "aria-hidden"?: boolean | "true" | "false";
}>;

type Tone = "white" | "muted" | "brand";

const TONE: Record<Tone, string> = {
  white: "bg-white",
  muted: "bg-surface-2",
  brand: "bg-brand-700 text-white",
};

interface SectionProps {
  id?: string;
  tone?: Tone;
  children: ReactNode;
  labelledBy?: string;
}

export function Section({
  id,
  tone = "white",
  children,
  labelledBy,
}: SectionProps) {
  return (
    <section
      id={id}
      aria-labelledby={labelledBy}
      className={`${TONE[tone]} scroll-mt-16 border-b border-black/[0.07] py-16 sm:py-20 lg:py-24`}
    >
      <Container>{children}</Container>
    </section>
  );
}

interface SectionHeaderProps {
  id: string;
  eyebrow: string;
  title: string;
  intro?: string;
  align?: "center" | "left";
  inverse?: boolean;
  className?: string;
}

export function SectionHeader({
  id,
  eyebrow,
  title,
  intro,
  align = "center",
  inverse = false,
  className = "",
}: SectionHeaderProps) {
  const alignment = align === "center" ? "mx-auto text-center" : "text-left";
  return (
    <div className={`max-w-2xl ${className || "mb-10 sm:mb-12"} ${alignment}`}>
      <p
        className={`mb-3 text-xs font-bold uppercase tracking-[0.12em] ${inverse ? "text-brand-100" : "text-brand-700"}`}
      >
        {eyebrow}
      </p>
      <h2
        id={id}
        className="text-[1.75rem] font-bold leading-tight tracking-tight text-balance sm:text-4xl"
      >
        {title}
      </h2>
      {intro ? (
        <p
          className={`mt-4 text-base leading-relaxed sm:text-lg ${inverse ? "text-brand-100" : "text-ink-secondary"}`}
        >
          {intro}
        </p>
      ) : null}
    </div>
  );
}

interface ButtonLinkProps {
  href: string;
  children: ReactNode;
  variant?: "primary" | "secondary" | "inverse" | "inverse-outline";
  size?: "md" | "lg";
  arrow?: boolean;
  className?: string;
  /** Opens in a new tab (used for WhatsApp). */
  external?: boolean;
}

const BUTTON_VARIANT: Record<
  NonNullable<ButtonLinkProps["variant"]>,
  string
> = {
  primary:
    "bg-brand-500 text-white shadow-[0_10px_24px_-8px_rgba(37,99,235,0.6)] hover:-translate-y-px hover:bg-brand-600 hover:shadow-[0_14px_28px_-8px_rgba(37,99,235,0.65)] active:translate-y-0 active:bg-brand-700 active:shadow-sm",
  secondary:
    "border border-black/15 bg-white text-ink-primary shadow-[0_6px_16px_-8px_rgba(11,13,18,0.28)] hover:-translate-y-px hover:bg-surface-2 hover:shadow-[0_10px_22px_-8px_rgba(11,13,18,0.32)] active:translate-y-0 active:shadow-sm",
  inverse:
    "bg-white text-brand-700 shadow-[0_10px_24px_-8px_rgba(8,18,60,0.55)] hover:-translate-y-px hover:bg-brand-50 active:translate-y-0 active:shadow-sm",
  "inverse-outline":
    "border border-white/30 bg-brand-600 text-white shadow-[0_8px_20px_-10px_rgba(8,18,60,0.5)] hover:-translate-y-px hover:bg-brand-500 active:translate-y-0 active:shadow-sm",
};

export function ButtonLink({
  href,
  children,
  variant = "primary",
  size = "lg",
  arrow = false,
  className = "",
  external = false,
}: ButtonLinkProps) {
  const sizing =
    size === "lg" ? "px-6 py-3.5 text-[15px]" : "px-4 py-2.5 text-sm";
  const classes = `inline-flex items-center justify-center gap-2 rounded-xl font-semibold whitespace-nowrap transition-all duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500 ${sizing} ${BUTTON_VARIANT[variant]} ${className}`;
  const content = (
    <>
      {children}
      {arrow ? <ArrowRight size={16} aria-hidden="true" /> : null}
    </>
  );
  return external ? (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={classes}
    >
      {content}
    </a>
  ) : (
    <Link href={href} className={classes}>
      {content}
    </Link>
  );
}

export function Badge({
  children,
  icon: Icon,
}: {
  children: ReactNode;
  icon?: IconType;
}) {
  return (
    <span className="inline-flex items-center gap-2 rounded-full border border-brand-100 bg-brand-50 px-3.5 py-1.5 text-xs font-semibold text-brand-700 sm:text-[13px]">
      {Icon ? (
        <Icon size={14} className="text-brand-500" aria-hidden="true" />
      ) : null}
      {children}
    </span>
  );
}

export function IconTile({
  icon: Icon,
  size = "md",
}: {
  icon: IconType;
  size?: "md" | "lg";
}) {
  const box = size === "lg" ? "h-12 w-12" : "h-10 w-10";
  return (
    <span
      className={`flex ${box} flex-shrink-0 items-center justify-center rounded-lg border border-brand-100 bg-brand-50 text-brand-600`}
    >
      <Icon size={size === "lg" ? 22 : 19} aria-hidden="true" />
    </span>
  );
}

export function Card({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`rounded-xl border border-black/[0.08] bg-white p-6 shadow-[var(--shadow-card)] ${className}`}
    >
      {children}
    </div>
  );
}

interface BrowserFrameProps {
  url: string;
  children: ReactNode;
  className?: string;
}

/** Decorative browser chrome around a real product screenshot. */
export function BrowserFrame({
  url,
  children,
  className = "",
}: BrowserFrameProps) {
  return (
    <div
      className={`overflow-hidden rounded-xl border border-black/10 bg-white shadow-[0_24px_60px_-20px_rgba(11,13,18,0.25)] ${className}`}
    >
      <div
        className="flex items-center gap-3 border-b border-black/[0.07] bg-surface-2 px-4 py-2.5"
        aria-hidden="true"
      >
        <span className="flex gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full bg-black/15" />
          <span className="h-2.5 w-2.5 rounded-full bg-black/15" />
          <span className="h-2.5 w-2.5 rounded-full bg-black/15" />
        </span>
        <span className="mx-auto max-w-[260px] flex-1 truncate rounded-md border border-black/[0.07] bg-white px-3 py-1 text-center font-mono text-[11px] text-ink-tertiary">
          {url}
        </span>
        <span className="hidden w-10 sm:block" />
      </div>
      {children}
    </div>
  );
}
