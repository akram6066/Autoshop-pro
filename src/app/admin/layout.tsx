import { requireAdminShell } from "@/lib/admin/require-admin";
import { AdminShell } from "./_components/AdminShell";

export const metadata = {
  title: "Admin — Kazivida",
  robots: {
    index: false,
    follow: false,
  },
};

export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const admin = await requireAdminShell();

  return (
    <AdminShell
      adminName={admin.fullName ?? admin.email ?? "Admin"}
      role={admin.role}
    >
      {children}
    </AdminShell>
  );
}
