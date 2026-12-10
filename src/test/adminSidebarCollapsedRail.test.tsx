import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { AdminSidebar } from "@/app/admin/_components/AdminSidebar";
import { AdminShell } from "@/app/admin/_components/AdminShell";

let mockPathname = "/admin/dashboard";
const mockPush = vi.fn();

vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
  useRouter: () => ({ push: mockPush }),
}));

vi.mock("next/image", () => ({
  default: (
    props: React.ImgHTMLAttributes<HTMLImageElement> & { priority?: boolean },
  ) => {
    const { priority: _priority, ...rest } = props;
    // eslint-disable-next-line @next/next/no-img-element
    return <img {...rest} alt={rest.alt ?? ""} />;
  },
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    auth: {
      signOut: vi.fn().mockResolvedValue({}),
    },
  }),
}));

describe("AdminSidebar & AdminShell icon-rail collapse", () => {
  const storageMap = new Map<string, string>();

  beforeEach(() => {
    mockPathname = "/admin/dashboard";
    mockPush.mockReset();
    storageMap.clear();
    Object.defineProperty(window, "localStorage", {
      writable: true,
      configurable: true,
      value: {
        getItem: (key: string) => storageMap.get(key) ?? null,
        setItem: (key: string, val: string) => {
          storageMap.set(key, String(val));
        },
        removeItem: (key: string) => {
          storageMap.delete(key);
        },
        clear: () => {
          storageMap.clear();
        },
      },
    });
    Object.defineProperty(window, "innerWidth", {
      writable: true,
      configurable: true,
      value: 1280,
    });
  });

  it("renders expanded admin labels and collapse button by default", () => {
    const onToggle = vi.fn();
    render(
      <AdminSidebar
        adminName="Test Admin"
        role="super_admin"
        collapsed={false}
        isMobile={false}
        onToggle={onToggle}
      />,
    );

    const aside = screen.getByLabelText("Admin sidebar navigation");
    expect(aside).toHaveAttribute("data-collapsed", "false");
    expect(screen.getByText("Admin Panel")).toBeInTheDocument();
    expect(screen.getByText("Subscriptions")).toBeInTheDocument();
    expect(screen.getByText("Test Admin")).toBeInTheDocument();

    const collapseBtn = screen.getByRole("button", {
      name: "Collapse admin sidebar",
    });
    expect(collapseBtn).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(collapseBtn);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("renders icon-only rail with tooltips when collapsed", () => {
    const onToggle = vi.fn();
    render(
      <AdminSidebar
        adminName="Test Admin"
        role="super_admin"
        collapsed={true}
        isMobile={false}
        onToggle={onToggle}
      />,
    );

    const aside = screen.getByLabelText("Admin sidebar navigation");
    expect(aside).toHaveAttribute("data-collapsed", "true");
    expect(screen.queryByText("Admin Panel")).not.toBeInTheDocument();
    expect(screen.queryByText("Subscriptions")).not.toBeInTheDocument();

    // Hovering a nav icon displays a portal tooltip
    const shopsLink = screen.getByRole("link", { name: "Shops" });
    fireEvent.mouseEnter(shopsLink);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Shops");
    fireEvent.mouseLeave(shopsLink);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    // Hovering the compact admin avatar shows identity tooltip
    const avatar = screen.getByLabelText("Signed in as Test Admin");
    fireEvent.mouseEnter(avatar);
    const identityTip = screen.getByRole("tooltip");
    expect(identityTip).toHaveTextContent("Signed in as");
    expect(identityTip).toHaveTextContent("Test Admin");

    // Expand button toggles back
    const expandBtn = screen.getByRole("button", {
      name: "Expand admin sidebar",
    });
    expect(expandBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(expandBtn);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("persists collapse preference in AdminShell and supports Ctrl+B shortcut", () => {
    render(
      <AdminShell adminName="Test Admin" role="super_admin">
        <div>Admin Content</div>
      </AdminShell>,
    );

    const aside = screen.getByLabelText("Admin sidebar navigation");
    expect(aside).toHaveAttribute("data-collapsed", "false");

    // Collapse via button
    fireEvent.click(
      screen.getByRole("button", { name: "Collapse admin sidebar" }),
    );
    expect(aside).toHaveAttribute("data-collapsed", "true");
    expect(localStorage.getItem("autoshop_admin_sidebar_collapsed")).toBe(
      "true",
    );

    // Expand via Ctrl+B
    fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    expect(aside).toHaveAttribute("data-collapsed", "false");
    expect(localStorage.getItem("autoshop_admin_sidebar_collapsed")).toBe(
      "false",
    );
  });
});
