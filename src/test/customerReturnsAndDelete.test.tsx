import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { customerReturnSchema } from "@/lib/validations/domain";
import { CustomerReturnModal } from "@/components/customers/CustomerReturnModal";
import { DeleteCustomerModal } from "@/components/customers/DeleteCustomerModal";
import { CustomerList } from "@/app/(shop)/customers/_components/CustomerList";
import type { Customer } from "@/types/app";

// ─── Mocks ───────────────────────────────────────────────────────────────────

const mockProcessReturn = vi.fn();
const mockDeleteCustomer = vi.fn();

vi.mock("@/hooks/useCustomers", () => ({
  useProcessCustomerReturn: () => ({
    mutateAsync: mockProcessReturn,
    isPending: false,
  }),
  useDeleteCustomer: () => ({
    mutateAsync: mockDeleteCustomer,
    isPending: false,
  }),
  useSaleItemsForReturn: (saleId: string | null) => {
    if (!saleId) return { data: [], isLoading: false };
    return {
      data: [
        {
          id: "item-1",
          sale_id: saleId,
          product_id: "11111111-1111-1111-1111-111111111111",
          variant_id: null,
          quantity: 4,
          unit_price: 15000,
          product_name: "Michelin Pilot Sport 4",
          sku: "TIR-MIC-205",
          size: "205/55R16",
          room_id: "room-main",
          already_returned_qty: 1, // 3 remaining
        },
      ],
      isLoading: false,
    };
  },
}));

vi.mock("@/hooks/useRooms", () => ({
  useRooms: () => ({
    data: [
      { id: "room-main", shop_id: "shop-1", name: "Main Floor" },
      { id: "room-back", shop_id: "shop-1", name: "Back Store" },
    ],
  }),
}));

const mockCustomer: Customer = {
  id: "cust-1",
  shop_id: "shop-1",
  name: "John Doe",
  phone: "0712345678",
  balance: -10000, // Owes 10,000
  created_at: "2026-01-01T00:00:00Z",
};

const mockSales = [
  {
    id: "sale-1",
    total_amount: 60000,
    amount_paid: 50000,
    payment_method: "credit",
    created_at: "2026-02-01T10:00:00Z",
  },
];

describe("Customer Returns & Deletion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ─── 1. Validation Schema Tests ─────────────────────────────────────────────
  describe("customerReturnSchema validation", () => {
    it("validates a correct return payload", () => {
      const valid = {
        product_id: "c4b3a291-1234-4567-89ab-cdef01234567",
        quantity: 2,
        unit_price: 15000,
        refund_method: "credit" as const,
        reason: "Defective tire",
        sale_id: "d4b3a291-1234-4567-89ab-cdef01234567",
        sale_item_id: "f4b3a291-1234-4567-89ab-cdef01234567",
        customer_id: "e4b3a291-1234-4567-89ab-cdef01234567",
      };
      const result = customerReturnSchema.safeParse(valid);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.quantity).toBe(2);
        expect(result.data.unit_price).toBe(15000);
        expect(result.data.refund_method).toBe("credit");
      }
    });

    it.each([
      ["sale_id", { sale_item_id: "f4b3a291-1234-4567-89ab-cdef01234567" }],
      ["sale_item_id", { sale_id: "d4b3a291-1234-4567-89ab-cdef01234567" }],
      ["both", {}],
    ])(
      "rejects a return without %s (refunds must reference the sale line)",
      (_missing, ids) => {
        const result = customerReturnSchema.safeParse({
          product_id: "c4b3a291-1234-4567-89ab-cdef01234567",
          quantity: 1,
          unit_price: 100,
          ...ids,
        });
        expect(result.success).toBe(false);
      },
    );

    it("rejects non-positive quantities", () => {
      const invalid = {
        product_id: "11111111-1111-1111-1111-111111111111",
        quantity: 0,
        unit_price: 15000,
      };
      const result = customerReturnSchema.safeParse(invalid);
      expect(result.success).toBe(false);
    });

    it("rejects invalid UUID product IDs", () => {
      const invalid = {
        product_id: "not-a-uuid",
        quantity: 1,
        unit_price: 1000,
      };
      const result = customerReturnSchema.safeParse(invalid);
      expect(result.success).toBe(false);
    });
  });

  // ─── 2. CustomerReturnModal UI Tests ────────────────────────────────────────
  describe("CustomerReturnModal", () => {
    it("renders item list and calculates refund based on remaining returnable stock", async () => {
      render(
        <CustomerReturnModal
          customer={mockCustomer}
          shopId="shop-1"
          sales={mockSales}
          onClose={vi.fn()}
        />,
      );

      // Verify title & customer name
      expect(screen.getByText("Customer Return")).toBeInTheDocument();
      expect(screen.getByText(/John Doe/)).toBeInTheDocument();

      // Item from mock sale has sold 4, returned 1 => 3 returnable
      expect(screen.getByText("Michelin Pilot Sport 4")).toBeInTheDocument();
      expect(screen.getByText("3 returnable")).toBeInTheDocument();

      // Default return quantity is 1 => Total Refund KES 15,000
      expect(screen.getByText("Total Refund Amount:")).toBeInTheDocument();
      expect(screen.getByText("KES 15,000")).toBeInTheDocument();
    });

    it("submits return with correct restock location and refund parameters", async () => {
      mockProcessReturn.mockResolvedValueOnce("ret-123");
      const onClose = vi.fn();

      render(
        <CustomerReturnModal
          customer={mockCustomer}
          shopId="shop-1"
          sales={mockSales}
          onClose={onClose}
        />,
      );

      // Click Confirm Return & Restock
      const submitBtn = screen.getByText("Confirm Return & Restock");
      fireEvent.click(submitBtn);

      await waitFor(() => {
        expect(mockProcessReturn).toHaveBeenCalledWith(
          expect.objectContaining({
            shop_id: "shop-1",
            customer_id: "cust-1",
            sale_id: "sale-1",
            sale_item_id: "item-1",
            product_id: "11111111-1111-1111-1111-111111111111",
            quantity: 1,
            unit_price: 15000,
            refund_amount: 15000,
            refund_method: "credit",
          }),
        );
      });
    });
  });

  // ─── 3. DeleteCustomerModal Tests ───────────────────────────────────────────
  describe("DeleteCustomerModal", () => {
    it("shows debt warning when deleting customer with negative balance", () => {
      render(
        <DeleteCustomerModal
          customer={mockCustomer}
          shopId="shop-1"
          onClose={vi.fn()}
        />,
      );

      expect(screen.getByText("Delete customer?")).toBeInTheDocument();
      expect(screen.getByText(/Outstanding Debt Warning/)).toBeInTheDocument();
      expect(screen.getByText(/10,000/)).toBeInTheDocument();
      expect(
        screen.getByText(/Historical sales records will remain preserved/),
      ).toBeInTheDocument();
    });

    it("does not show debt warning when customer balance is zero or credit", () => {
      const cleanCustomer: Customer = {
        ...mockCustomer,
        balance: 0,
      };

      render(
        <DeleteCustomerModal
          customer={cleanCustomer}
          shopId="shop-1"
          onClose={vi.fn()}
        />,
      );

      expect(screen.queryByText(/Outstanding Debt Warning/)).toBeNull();
    });

    it("executes deleteCustomer on confirm", async () => {
      mockDeleteCustomer.mockResolvedValueOnce(undefined);
      const onDeleted = vi.fn();
      const onClose = vi.fn();

      render(
        <DeleteCustomerModal
          customer={mockCustomer}
          shopId="shop-1"
          onClose={onClose}
          onDeleted={onDeleted}
        />,
      );

      fireEvent.click(screen.getByText("Delete customer"));

      await waitFor(() => {
        expect(mockDeleteCustomer).toHaveBeenCalledWith({
          shopId: "shop-1",
          customerId: "cust-1",
        });
        expect(onDeleted).toHaveBeenCalled();
        expect(onClose).toHaveBeenCalled();
      });
    });
  });

  // ─── 4. CustomerList Delete Button Tests ────────────────────────────────────
  describe("CustomerList with delete actions", () => {
    it("renders delete action buttons for customers", () => {
      const onDelete = vi.fn();
      render(
        <CustomerList
          customers={[mockCustomer]}
          isLoading={false}
          isError={false}
          search=""
          onCollect={vi.fn()}
          onDelete={onDelete}
        />,
      );

      const deleteBtns = screen.getAllByLabelText(
        `Delete ${mockCustomer.name}`,
      );
      expect(deleteBtns.length).toBeGreaterThanOrEqual(1);

      fireEvent.click(deleteBtns[0]);
      expect(onDelete).toHaveBeenCalledWith(mockCustomer);
    });
  });
});
