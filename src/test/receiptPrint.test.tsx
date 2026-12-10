import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import {
  ReceiptDocument,
  ReceiptPrint,
  type PrintableSale,
  type ReceiptSaleItem,
} from "@/app/(shop)/sales/_components/ReceiptPrint";
import { SaleReceipt } from "@/components/pos/SaleReceipt";
import type { Shop } from "@/types/app";

vi.mock("@/stores/authStore", () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({
      shop: {
        id: "shop-1",
        name: "Nairobi Auto Spares",
        address: "Kirinyaga Road, Nairobi",
        created_at: "2026-01-01T00:00:00Z",
        plan: "pro",
      },
      profile: {
        id: "user-1",
        shop_id: "shop-1",
        full_name: "Jane Doe",
        role: "owner",
        created_at: "2026-01-01T00:00:00Z",
      },
    }),
}));

const SHOP: Shop = {
  id: "shop-1",
  name: "Nairobi Auto Spares",
  address: "Kirinyaga Road, Nairobi",
  created_at: "2026-01-01T00:00:00Z",
  plan: "pro",
};

const SALE: PrintableSale = {
  id: "12345678-aaaa-bbbb-cccc-123456789012",
  invoice_number: "INV-2026-0042",
  total_amount: 12500,
  payment_method: "partial",
  created_at: "2026-11-13T09:15:00Z",
  staff_name: "Jane Doe",
  amount_paid: 8000,
  delivery_address: "Westlands, Ring Rd",
  customer_name: "John Kamau",
  delivery_fee: 500,
};

const ITEMS: ReceiptSaleItem[] = [
  {
    id: "item-1",
    quantity: 2,
    unit_price: 6000,
    original_price: 6500,
    override_reason: "Loyal customer",
    products: { name: "Brake Pad Set", sku: "BP-402" },
  },
];

describe("ReceiptPrint & ReceiptDocument", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("portals #printable-receipt directly onto document.body without 80mm lock", () => {
    const { container } = render(
      <div data-testid="modal-wrapper">
        <ReceiptPrint sale={SALE} items={ITEMS} shop={SHOP} />
      </div>,
    );

    expect(container.querySelector("#printable-receipt")).toBeNull();
    const printable = document.body.querySelector("#printable-receipt");
    expect(printable).not.toBeNull();
    expect(printable?.parentElement).toBe(document.body);
    expect(printable?.getAttribute("style") ?? "").not.toContain("80mm");
  });

  it("renders Letter receipt details, line items, delivery fee, and balance due", () => {
    render(<ReceiptDocument sale={SALE} items={ITEMS} shop={SHOP} />);

    expect(screen.getByText("Nairobi Auto Spares")).toBeInTheDocument();
    expect(screen.getByText("INV-2026-0042")).toBeInTheDocument();
    expect(screen.getByText("Jane Doe")).toBeInTheDocument();
    expect(screen.getByText("John Kamau")).toBeInTheDocument();
    expect(screen.getByText("Westlands, Ring Rd")).toBeInTheDocument();
    expect(screen.getByText("Brake Pad Set")).toBeInTheDocument();
    expect(screen.getByText("SKU: BP-402")).toBeInTheDocument();
    expect(screen.getByText(/Loyal customer/)).toBeInTheDocument();
    expect(screen.getByText("Delivery Fee")).toBeInTheDocument();
    expect(screen.getAllByText("Balance Due")).toHaveLength(2);
    expect(screen.getByText("KES 4,500")).toBeInTheDocument();
  });

  it("renders VOIDED badge when sale is voided", () => {
    render(
      <ReceiptDocument
        sale={{ ...SALE, status: "voided" }}
        items={ITEMS}
        shop={SHOP}
      />,
    );

    expect(screen.getAllByText("Voided").length).toBeGreaterThanOrEqual(1);
  });
});

describe("SaleReceipt preview & print", () => {
  it("opens responsive preview modal and calls window.print", () => {
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});
    const onDismiss = vi.fn();

    render(
      <SaleReceipt
        onDismiss={onDismiss}
        receipt={{
          saleId: "sale-12345678",
          invoice_number: "INV-2026-0099",
          total: 5000,
          paymentMethod: "cash",
          items: [
            {
              cartKey: "ck-1",
              product: {
                id: "prod-1",
                shop_id: "shop-1",
                room_id: "room-1",
                name: "Oil Filter",
                sku: "OF-100",
                category: "Filters",
                quantity: 10,
                min_stock: 2,
                price: 2500,
                size: null,
                updated_at: "2026-01-01T00:00:00Z",
              },
              quantity: 2,
              unit_price: 2500,
            },
          ],
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(screen.getByText("Receipt preview")).toBeInTheDocument();
    expect(screen.getAllByText("Oil Filter").length).toBeGreaterThanOrEqual(1);

    fireEvent.click(
      screen.getAllByRole("button", { name: /Print receipt/i })[0],
    );
    expect(printSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
    expect(screen.queryByText("Receipt preview")).not.toBeInTheDocument();
  });
});
