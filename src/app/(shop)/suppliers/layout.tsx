import { PermissionGuard } from "@/components/shop/PermissionGuard";
import { PurchasingGuard } from "@/components/shop/PurchasingGuard";
import type { ReactNode } from "react";

export default function SuppliersLayout({ children }: { children: ReactNode }) {
  return (
    <PermissionGuard permission="manage_purchases">
      <PurchasingGuard>{children}</PurchasingGuard>
    </PermissionGuard>
  );
}
