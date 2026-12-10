import { notFound } from "next/navigation";
import type { ReactNode } from "react";

// Sentry's demo page deliberately throws errors. Never expose it in production.
export default function SentryExampleLayout({
  children,
}: {
  children: ReactNode;
}) {
  if (process.env.NODE_ENV === "production") notFound();
  return children;
}
