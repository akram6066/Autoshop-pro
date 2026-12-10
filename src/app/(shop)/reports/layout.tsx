import { PermissionGuard } from "@/components/shop/PermissionGuard";
import type { ReactNode } from "react";

export default function ReportsLayout({ children }: { children: ReactNode }) {
  return (
    <PermissionGuard permission="view_reports">{children}</PermissionGuard>
  );
}
