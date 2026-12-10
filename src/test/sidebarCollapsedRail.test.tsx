import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { Sidebar } from "@/components/shop/Sidebar";

let mockPathname = "/dashboard";

vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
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

vi.mock("@/stores/authStore", () => ({
  useAuthStore: (selector: (s: { shops: unknown[] }) => unknown) =>
    selector({ shops: [{ id: "shop-1" }] }),
  selectShops: (s: { shops: unknown[] }) => s.shops,
  selectPurchasingEnabled: () => true,
}));

describe("Sidebar icon-rail collapse behavior", () => {
  beforeEach(() => {
    mockPathname = "/dashboard";
  });

  it("renders full labels and collapse control when expanded", () => {
    const onToggle = vi.fn();
    render(
      <Sidebar
        role="owner"
        isPaidPlan={true}
        collapsed={false}
        onToggle={onToggle}
      />,
    );

    const aside = screen.getByLabelText("Sidebar navigation");
    expect(aside).toHaveAttribute("data-collapsed", "false");
    expect(screen.getByText("Dashboard")).toBeInTheDocument();
    expect(screen.getByText("Inventory")).toBeInTheDocument();
    expect(screen.getByText("Contact Support")).toBeInTheDocument();

    const collapseBtn = screen.getByRole("button", {
      name: "Collapse sidebar",
    });
    expect(collapseBtn).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(collapseBtn);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("renders icon-only rail with expand button when collapsed", () => {
    const onToggle = vi.fn();
    render(
      <Sidebar
        role="owner"
        isPaidPlan={true}
        collapsed={true}
        onToggle={onToggle}
      />,
    );

    const aside = screen.getByLabelText("Sidebar navigation");
    expect(aside).toHaveAttribute("data-collapsed", "true");
    // Inline text labels are not rendered in icon-only mode
    expect(screen.queryByText("Dashboard")).not.toBeInTheDocument();
    expect(screen.queryByText("Need help?")).not.toBeInTheDocument();

    // Direct links and groups remain accessible via aria-label
    expect(screen.getByRole("link", { name: "Dashboard" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "POS" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Inventory" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Contact Support" }),
    ).toBeInTheDocument();

    const expandBtn = screen.getByRole("button", { name: "Expand sidebar" });
    expect(expandBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(expandBtn);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("shows portal tooltip when hovering a collapsed direct link", () => {
    render(
      <Sidebar
        role="owner"
        isPaidPlan={true}
        collapsed={true}
        onToggle={vi.fn()}
      />,
    );

    const posLink = screen.getByRole("link", { name: "POS" });
    fireEvent.mouseEnter(posLink);

    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent("POS");
  });

  it("opens a flyout submenu for grouped items in collapsed mode and closes on Escape", () => {
    mockPathname = "/stock-alerts";
    render(
      <Sidebar
        role="owner"
        isPaidPlan={true}
        collapsed={true}
        onToggle={vi.fn()}
      />,
    );

    const inventoryBtn = screen.getByRole("button", { name: "Inventory" });
    fireEvent.click(inventoryBtn);

    const menu = screen.getByRole("menu", { name: "Inventory" });
    expect(menu).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "Products" }),
    ).toBeInTheDocument();

    const activeChild = screen.getByRole("menuitem", { name: "Stock Alerts" });
    expect(activeChild).toHaveAttribute("aria-current", "page");

    // Pressing Escape dismisses the flyout and restores focus to the trigger
    fireEvent.keyDown(document, { key: "Escape" });
    expect(
      screen.queryByRole("menu", { name: "Inventory" }),
    ).not.toBeInTheDocument();
    expect(inventoryBtn).toHaveFocus();
  });

  it("shows portal tooltip for the collapsed support icon", () => {
    render(
      <Sidebar
        role="owner"
        isPaidPlan={true}
        collapsed={true}
        onToggle={vi.fn()}
      />,
    );

    const supportLink = screen.getByRole("link", { name: "Contact Support" });
    fireEvent.mouseEnter(supportLink);

    expect(screen.getByRole("tooltip")).toHaveTextContent("Contact Support");

    fireEvent.mouseLeave(supportLink);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("renders Sales as a direct link and groups Customers & Suppliers under Contacts for owners", () => {
    mockPathname = "/customers";
    render(
      <Sidebar
        role="owner"
        isPaidPlan={true}
        collapsed={false}
        onToggle={vi.fn()}
      />,
    );

    const salesLink = screen.getByRole("link", { name: "Sales" });
    expect(salesLink).toHaveAttribute("href", "/sales");

    const contactsBtn = screen.getByRole("button", { name: "Contacts" });
    expect(contactsBtn).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("link", { name: "Customers" })).toHaveAttribute(
      "href",
      "/customers",
    );
    expect(screen.getByRole("link", { name: "Suppliers" })).toHaveAttribute(
      "href",
      "/suppliers",
    );
  });

  it("collapses Contacts into a direct Customers link for staff", () => {
    render(
      <Sidebar
        role="staff"
        isPaidPlan={true}
        collapsed={false}
        onToggle={vi.fn()}
      />,
    );

    expect(
      screen.queryByRole("button", { name: "Contacts" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Customers" })).toHaveAttribute(
      "href",
      "/customers",
    );
    expect(
      screen.queryByRole("link", { name: "Suppliers" }),
    ).not.toBeInTheDocument();
  });
});
