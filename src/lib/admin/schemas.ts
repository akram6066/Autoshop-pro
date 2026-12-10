import { z } from "zod";
import { ADMIN_ROLES } from "@/lib/admin/permissions";
import { pgUuid } from "@/lib/validations/uuid";

const uuid = pgUuid("Invalid ID");

export const updateShopSchema = z.object({
  id: uuid,
  name: z.string().min(1, "Name required").max(255, "Name too long"),
  address: z.string().max(500, "Address too long").nullable().optional(),
});

// role = null revokes admin access.
export const setAdminRoleSchema = z.object({
  userId: uuid,
  role: z.enum(ADMIN_ROLES).nullable(),
  reason: z.string().trim().max(500).optional(),
});

export const createAdminUserSchema = z.object({
  fullName: z
    .string()
    .trim()
    .min(1, "Full name is required")
    .max(150, "Full name too long"),
  email: z.string().trim().email("Invalid email address").max(255),
  password: z
    .string()
    .min(8, "Password must be at least 8 characters")
    .max(128, "Password too long"),
  role: z.enum(ADMIN_ROLES),
});

export const updatePlanSchema = z.object({
  id: uuid,
  display_name: z
    .string()
    .trim()
    .min(1, "Display name required")
    .max(100)
    .optional(),
  price_kes: z.number().int().min(0).max(10_000_000).optional(),
  annual_discount_pct: z
    .number()
    .int()
    .min(0)
    .max(100, "Discount cannot exceed 100%")
    .optional(),
  trial_days: z.number().int().min(0).max(365).optional(),
  // Every limit is a real cap: there is no "unlimited" value.
  max_shops: z.number().int().min(1).max(1_000).optional(),
  max_products_per_shop: z.number().int().min(1).max(100_000).optional(),
  max_staff_per_shop: z.number().int().min(1).max(500).optional(),
  max_sales_per_month: z.number().int().min(1).max(1_000_000).optional(),
  max_rooms_per_shop: z.number().int().min(1).max(500).optional(),
  max_categories_per_owner: z.number().int().min(1).max(1_000).optional(),
});

export const deleteUserSchema = z.object({
  userId: uuid,
});

export const extendTrialSchema = z.object({
  userId: uuid,
  days: z.number().int().min(1, "Min 1 day").max(365, "Max 365 days"),
});

export const grantFreeAccessSchema = z.object({
  userId: uuid,
  notes: z.string().max(1000, "Notes max 1000 chars").optional(),
});

export const activatePlanSchema = z.object({
  userId: uuid,
  planName: z.enum(["trial", "pro", "ultra_pro", "free_forever"]),
  months: z.number().int().min(1).max(60),
});

export const extendSubscriptionSchema = z.object({
  userId: uuid,
  months: z.number().int().min(1).max(60),
});

export const updateInquiryStatusSchema = z.object({
  id: uuid,
  status: z.enum(["read", "replied"]),
});

export const saveTrialSettingsSchema = z.object({
  enabled: z.boolean(),
  days: z.number().int().min(1).max(365),
});

export const shopIdSchema = z.object({ id: uuid });
export const userIdSchema = z.object({ userId: uuid });
export const logIdSchema = z.object({ id: uuid });

export const TICKET_STATUSES = [
  "open",
  "in_progress",
  "waiting_customer",
  "resolved",
  "closed",
] as const;
export const TICKET_PRIORITIES = ["low", "normal", "high", "urgent"] as const;

export const updateTicketSchema = z.object({
  id: uuid,
  ticketStatus: z.enum(TICKET_STATUSES).optional(),
  priority: z.enum(TICKET_PRIORITIES).optional(),
  assignedTo: uuid.nullable().optional(),
});

export const addTicketNoteSchema = z.object({
  ticketId: uuid,
  kind: z.enum(["internal", "communication"]),
  body: z
    .string()
    .trim()
    .min(1, "Write something first.")
    .max(4000, "Keep it under 4000 characters."),
});
