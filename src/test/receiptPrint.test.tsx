import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import {
  ReceiptDocument,
  ReceiptPrint,
  type PrintableSale,
  type ReceiptSaleItem,
} from "@/app/(shop)/sales/_components/ReceiptPrint";
import { SaleReceipt } from "@/components/pos/SaleReceipt";
import { setReceiptPaperSize } from "@/lib/receipt/paperSize";
import type { Shop } from "@/types/app";

vi.mock("@/stores/authStore", () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({
      shop: {
        id: "shop-1",
        name: "Nairobi Auto Spares",
        address: "Kirinyaga Road, Nairobi",
        phone: "+254 799 964 428",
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
  phone: "+254 799 964 428",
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
    setReceiptPaperSize("letter");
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

  it("renders official receipt details without internal price-adjustment reasons", () => {
    render(<ReceiptDocument sale={SALE} items={ITEMS} shop={SHOP} />);

    expect(screen.getByText("Sales Receipt")).toBeInTheDocument();
    expect(screen.getByText("Nairobi Auto Spares")).toBeInTheDocument();
    expect(screen.getByText("Kirinyaga Road, Nairobi")).toBeInTheDocument();
    expect(screen.getByText("Tel: +254 799 964 428")).toBeInTheDocument();
    expect(screen.getByText("INV-2026-0042")).toBeInTheDocument();
    expect(screen.getByText("Jane Doe")).toBeInTheDocument();
    expect(screen.getByText("John Kamau")).toBeInTheDocument();
    expect(screen.getByText("Westlands, Ring Rd")).toBeInTheDocument();
    expect(screen.getByText("Brake Pad Set")).toBeInTheDocument();
    expect(screen.getByText("SKU: BP-402")).toBeInTheDocument();
    expect(screen.queryByText(/Loyal customer/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Adjusted from/i)).not.toBeInTheDocument();
    expect(screen.getByText("Delivery Fee")).toBeInTheDocument();
    expect(screen.getAllByText("Balance Due")).toHaveLength(2);
    expect(screen.getByText("KES 4,500")).toBeInTheDocument();
  });

  it("omits customer section when no customer name is recorded", () => {
    render(
      <ReceiptDocument
        sale={{ ...SALE, customer_name: null, delivery_address: null }}
        items={ITEMS}
        shop={SHOP}
      />,
    );
    expect(screen.queryByText(/Walk-in Customer/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Customer$/i)).not.toBeInTheDocument();
  });

  it("omits shop phone line when shop has no phone or whitespace-only phone", () => {
    const { rerender } = render(
      <ReceiptDocument
        sale={SALE}
        items={ITEMS}
        shop={{ ...SHOP, phone: null }}
      />,
    );
    expect(screen.queryByText(/Tel:/)).not.toBeInTheDocument();

    rerender(
      <ReceiptDocument
        sale={SALE}
        items={ITEMS}
        shop={{ ...SHOP, phone: "   " }}
      />,
    );
    expect(screen.queryByText(/Tel:/)).not.toBeInTheDocument();
  });

  it("renders shop phone even when shop address is absent", () => {
    render(
      <ReceiptDocument
        sale={SALE}
        items={ITEMS}
        shop={{ ...SHOP, address: null, phone: "0799-964-428" }}
      />,
    );
    expect(
      screen.queryByText("Kirinyaga Road, Nairobi"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Tel: 0799-964-428")).toBeInTheDocument();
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
    expect(
      screen.getAllByText("Tel: +254 799 964 428").length,
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Oil Filter").length).toBeGreaterThanOrEqual(1);

    fireEvent.click(
      screen.getAllByRole("button", { name: /Print receipt/i })[0],
    );
    expect(printSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
    expect(screen.queryByText("Receipt preview")).not.toBeInTheDocument();
  });

  it("switches between Letter, 80mm, 58mm, and 50mm paper sizes and updates #printable-receipt", () => {
    render(
      <SaleReceipt
        onDismiss={vi.fn()}
        receipt={{
          saleId: "sale-87654321",
          invoice_number: "INV-2026-0100",
          total: 2500,
          paymentMethod: "mpesa",
          items: [
            {
              cartKey: "ck-1",
              product: {
                id: "prod-1",
                shop_id: "shop-1",
                room_id: "room-1",
                name: "Spark Plug",
                sku: "SP-01",
                category: "Engine",
                quantity: 10,
                min_stock: 2,
                price: 2500,
                size: null,
                updated_at: "2026-01-01T00:00:00Z",
              },
              quantity: 1,
              unit_price: 2500,
            },
          ],
        }}
      />,
    );

    const printable = document.body.querySelector("#printable-receipt");
    expect(printable?.getAttribute("data-paper")).toBe("letter");

    for (const size of ["80mm", "58mm", "50mm"] as const) {
      fireEvent.click(screen.getByRole("button", { name: size }));
      expect(printable?.getAttribute("data-paper")).toBe(size);
      const styleText = printable?.querySelector("style")?.textContent ?? "";
      expect(styleText).toContain(`size: ${size} auto`);
    }

    fireEvent.click(screen.getByRole("button", { name: "Letter" }));
    expect(printable?.getAttribute("data-paper")).toBe("letter");
    expect(printable?.querySelector("style")).toBeNull();
  });
});

describe("Thermal receipt layouts (80mm to 50mm)", () => {
  it.each(["80mm", "58mm", "50mm"] as const)(
    "renders compact thermal receipt for %s roll without Walk-in Customer or adjustment reasons",
    (size) => {
      render(
        <ReceiptDocument
          sale={{ ...SALE, customer_name: null, delivery_address: null }}
          items={ITEMS}
          shop={SHOP}
          paperSize={size}
        />,
      );

      expect(screen.getByText("Nairobi Auto Spares")).toBeInTheDocument();
      expect(screen.getByText("Tel: +254 799 964 428")).toBeInTheDocument();
      expect(screen.getByText("Brake Pad Set")).toBeInTheDocument();
      expect(screen.getByText("SKU: BP-402")).toBeInTheDocument();
      expect(screen.queryByText(/Walk-in Customer/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/Loyal customer/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/Adjusted from/i)).not.toBeInTheDocument();
    },
  );
});
