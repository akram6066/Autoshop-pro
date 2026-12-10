import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { LowStockProduct } from "@/types/app";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  items: [] as LowStockProduct[],
  isLoading: false,
  rooms: [
    { id: "room-1", shop_id: "shop-1", name: "Front Store", created_at: "" },
    { id: "room-2", shop_id: "shop-1", name: "Warehouse", created_at: "" },
  ],
  categories: [
    {
      id: "cat-1",
      owner_id: "owner-1",
      name: "Battery",
      color: "#000",
      created_at: "",
    },
    {
      id: "cat-2",
      owner_id: "owner-1",
      name: "Brake",
      color: "#111",
      created_at: "",
    },
  ],
  restockModalProps: null as Record<string, unknown> | null,
  adjustModalProps: null as Record<string, unknown> | null,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.push, back: vi.fn() }),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/stores/authStore", () => ({
  useAuthStore: (
    selector: (s: { shopId: string; user: { id: string } }) => unknown,
  ) => selector({ shopId: "shop-1", user: { id: "user-1" } }),
  selectShopId: (s: { shopId: string }) => s.shopId,
  selectUser: (s: { user: { id: string } }) => s.user,
  selectPurchasingEnabled: () => true,
}));

vi.mock("@/hooks/useLowStockProducts", () => ({
  useLowStockProducts: () => ({
    items: mocks.items,
    isLoading: mocks.isLoading,
    isRefetching: false,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/hooks/useRooms", () => ({
  useRooms: () => ({ data: mocks.rooms }),
}));

vi.mock("@/hooks/useCategories", () => ({
  useCategories: () => ({ data: mocks.categories }),
}));

vi.mock("@/hooks/useDebounce", () => ({
  useDebounce: <T,>(value: T) => value,
}));

vi.mock("@/app/(shop)/inventory/_components/RestockModal", () => ({
  RestockModal: (props: Record<string, unknown>) => {
    mocks.restockModalProps = props;
    return <div data-testid="mock-restock-modal">RestockModal</div>;
  },
}));

vi.mock("@/app/(shop)/inventory/_components/StockAdjustmentModal", () => ({
  StockAdjustmentModal: (props: Record<string, unknown>) => {
    mocks.adjustModalProps = props;
    return (
      <div data-testid="mock-stock-adjustment-modal">StockAdjustmentModal</div>
    );
  },
}));

import { LowStockTable } from "@/app/(shop)/dashboard/_components/LowStockTable";
import StockAlertsPage from "@/app/(shop)/stock-alerts/page";

function makeItems(count: number): LowStockProduct[] {
  return Array.from({ length: count }, (_, idx) => {
    const n = idx + 1;
    const hour = String(n % 24).padStart(2, "0");
    const day = String(1 + Math.floor(n / 24)).padStart(2, "0");
    return {
      id: `prod-${n}`,
      name: `Product ${n}`,
      sku: `SKU-${n}`,
      quantity: n % 3 === 0 ? 0 : 2,
      min_stock: 5,
      room_id: n % 2 === 0 ? "room-2" : "room-1",
      category: n % 2 === 0 ? "Brake" : "Battery",
      rowKey: `prod-${n}:simple`,
      baseName: `Product ${n}`,
      hasVariants: false,
      variantId: null,
      updatedAt: `2026-12-${day}T${hour}:00:00.000Z`,
    };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.items = [];
  mocks.isLoading = false;
  mocks.restockModalProps = null;
  mocks.adjustModalProps = null;
});

describe("Dashboard LowStockTable", () => {
  it("renders nothing when items is empty", () => {
    const { container } = render(<LowStockTable items={[]} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders all items without footer when items <= 5 and links View all to /stock-alerts", () => {
    const items = makeItems(3);
    render(<LowStockTable items={items} />);

    const rows = within(screen.getByRole("table")).getAllByRole("row");
    expect(rows).toHaveLength(4); // header + 3 items
    expect(screen.getByText("3")).toBeInTheDocument();
    expect(screen.queryByText(/Showing latest/i)).not.toBeInTheDocument();

    const viewAllLink = screen.getByRole("link", { name: /View all →/i });
    expect(viewAllLink).toHaveAttribute("href", "/stock-alerts");
  });

  it("caps preview at latest 5 items when there are 12 items, links to /stock-alerts, and keeps duplicate-id variant rows distinct", () => {
    const baseItems = makeItems(10);
    const duplicateParentVariants: LowStockProduct[] = [
      {
        id: "shared-prod",
        name: "Amaron — 70Ah",
        sku: "AMR-70",
        size: "70Ah",
        quantity: 0,
        min_stock: 4,
        room_id: "room-1",
        category: "Battery",
        rowKey: "shared-prod:v1",
        baseName: "Amaron",
        hasVariants: true,
        variantId: "v1",
        updatedAt: "2026-12-02T23:50:00.000Z",
      },
      {
        id: "shared-prod",
        name: "Amaron — 100Ah",
        sku: "AMR-100",
        size: "100Ah",
        quantity: 1,
        min_stock: 4,
        room_id: "room-1",
        category: "Battery",
        rowKey: "shared-prod:v2",
        baseName: "Amaron",
        hasVariants: true,
        variantId: "v2",
        updatedAt: "2026-12-02T23:40:00.000Z",
      },
    ];

    render(
      <LowStockTable items={[...baseItems, ...duplicateParentVariants]} />,
    );

    const tableRows = within(screen.getByRole("table")).getAllByRole("row");
    expect(tableRows).toHaveLength(6); // header + 5 preview rows
    expect(screen.getByText("12")).toBeInTheDocument();
    expect(
      screen.getByText("Showing latest 5 of 12 alerts"),
    ).toBeInTheDocument();

    const headerViewAll = screen.getByRole("link", { name: "View all →" });
    const footerViewAll = screen.getByRole("link", { name: "View all 12 →" });
    expect(headerViewAll).toHaveAttribute("href", "/stock-alerts");
    expect(footerViewAll).toHaveAttribute("href", "/stock-alerts");

    const variantLink1 = screen.getByRole("link", { name: "Amaron — 70Ah" });
    const variantLink2 = screen.getByRole("link", { name: "Amaron — 100Ah" });
    expect(variantLink1).toHaveAttribute("href", "/inventory/shared-prod");
    expect(variantLink2).toHaveAttribute("href", "/inventory/shared-prod");
  });
});

describe("StockAlertsPage (/stock-alerts)", () => {
  it("renders empty state when there are no low stock alerts", () => {
    mocks.items = [];
    render(<StockAlertsPage />);

    expect(screen.getByText("All stocked up!")).toBeInTheDocument();
    const dashboardLinks = screen.getAllByRole("link", {
      name: /← Dashboard/i,
    });
    expect(dashboardLinks.length).toBeGreaterThan(0);
    for (const link of dashboardLinks) {
      expect(link).toHaveAttribute("href", "/dashboard");
    }
  });

  it("filters by status, search, location, and category, and paginates 30 items (25 then 5)", () => {
    mocks.items = makeItems(30);
    render(<StockAlertsPage />);

    expect(
      screen.getByRole("button", { name: "All (30)" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Out of stock (10)" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Running low (20)" }),
    ).toBeInTheDocument();

    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(26); // header + 25 rows
    expect(screen.getAllByText("1–25 of 30").length).toBeGreaterThan(0);

    fireEvent.click(screen.getAllByRole("button", { name: "Next →" })[0]);
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(
      6,
    ); // header + 5 rows
    expect(screen.getAllByText("26–30 of 30").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "Out of stock (10)" }));
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(
      11,
    ); // header + 10 out-of-stock rows

    fireEvent.change(
      screen.getByPlaceholderText("Search low stock products..."),
      {
        target: { value: "Product 30" },
      },
    );
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(
      2,
    );

    fireEvent.change(screen.getByLabelText("Filter by location"), {
      target: { value: "room-1" },
    });
    expect(
      screen.getByText("No matching low stock alerts"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(
      26,
    );
  });

  it("routes Restock safely: simple product -> RestockModal, matched variant -> StockAdjustmentModal, unmatched variant -> product page", () => {
    mocks.items = [
      {
        id: "simple-1",
        name: "Oil Filter",
        sku: "OIL-1",
        quantity: 2,
        min_stock: 5,
        room_id: "room-1",
        category: "Filter",
        rowKey: "simple-1:simple",
        baseName: "Oil Filter",
        hasVariants: false,
        variantId: null,
        updatedAt: "2026-12-02T12:00:00.000Z",
      },
      {
        id: "sized-1",
        name: "Amaron — 70Ah",
        sku: "AMR-70",
        size: "70Ah",
        quantity: 1,
        min_stock: 4,
        room_id: "room-1",
        category: "Battery",
        rowKey: "sized-1:var-70",
        baseName: "Amaron",
        hasVariants: true,
        variantId: "var-70",
        updatedAt: "2026-12-02T11:00:00.000Z",
      },
      {
        id: "sized-2",
        name: "Tire — Unknown",
        sku: "TIR-U",
        quantity: 0,
        min_stock: 3,
        room_id: "room-2",
        category: "Tire",
        rowKey: "sized-2:unmatched:2",
        baseName: "Tire",
        hasVariants: true,
        variantId: null,
        updatedAt: "2026-12-02T10:00:00.000Z",
      },
    ];

    render(<StockAlertsPage />);

    const table = screen.getByRole("table");
    const restockButtons = within(table).getAllByRole("button", {
      name: "Restock",
    });

    // Row 0: simple-1 -> RestockModal
    fireEvent.click(restockButtons[0]);
    expect(screen.getByTestId("mock-restock-modal")).toBeInTheDocument();
    expect(mocks.restockModalProps?.product).toMatchObject({
      id: "simple-1",
      name: "Oil Filter",
      roomName: "Front Store",
    });

    // Row 1: sized-1 -> StockAdjustmentModal with variantId
    fireEvent.click(restockButtons[1]);
    expect(
      screen.getByTestId("mock-stock-adjustment-modal"),
    ).toBeInTheDocument();
    expect(mocks.adjustModalProps).toMatchObject({
      variantId: "var-70",
      defaultType: "RESTOCK",
    });

    // Row 2: sized-2 (unmatched variant) -> router.push(/inventory/sized-2)
    fireEvent.click(restockButtons[2]);
    expect(mocks.push).toHaveBeenCalledWith("/inventory/sized-2");
  });
});
