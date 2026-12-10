import { z } from "zod";
import { pgUuid } from "./uuid";

export const staffInviteSchema = z.object({
  shop_id: pgUuid("Invalid shop ID format"),
  email: z
    .string()
    .trim()
    .min(1, "Email is required")
    .email("Enter a valid email address")
    .transform((v) => v.toLowerCase()),
  password: z
    .string()
    .min(8, "Password must be at least 8 characters")
    .max(128, "Password is too long"),
  full_name: z
    .string()
    .trim()
    .min(1, "Full name is required")
    .max(200, "Full name is too long"),
});

export const accountDeleteSchema = z.object({
  confirm: z.literal(true),
});

export const syncPayloadSchema = z.object({
  shop_id: pgUuid(),
  commands: z
    .array(
      z.object({
        id: pgUuid(),
        // Supabase user that created the queue entry. /api/sync refuses to
        // execute a command unless it equals the authenticated caller.
        owner_user_id: pgUuid().nullish(),
        // Present only when an OWNER re-submits a quarantined legacy operation
        // (owner-reviewed recovery). The server honours it only for a
        // server-verified owner of the shop, for the four recoverable
        // commands; legacy_actor_id is an unverified hint, audit only.
        recovery: z.object({ legacy_actor_id: pgUuid().nullish() }).optional(),
        command: z.string().max(50),
        payload: z.record(z.string(), z.unknown()).refine(
          (val) => {
            // Check depth to prevent CPU DoS
            const getDepth = (obj: unknown): number => {
              if (obj && typeof obj === "object") {
                const values = Object.values(obj);
                if (values.length === 0) return 1;
                return 1 + Math.max(...values.map(getDepth));
              }
              return 0;
            };
            return getDepth(val) <= 5;
          },
          { message: "Payload too deep" },
        ),
        created_at: z.string().datetime(),
      }),
    )
    .max(50, "Batch too large (max 50 commands)"),
});

/** Owner removes one member from their own shop (membership only). */
export const removeShopMemberSchema = z.object({
  shop_id: pgUuid("Invalid shop ID"),
  user_id: pgUuid("Invalid user ID"),
});

export type StaffInviteInput = z.infer<typeof staffInviteSchema>;
export type AccountDeleteInput = z.infer<typeof accountDeleteSchema>;
export type SyncPayloadInput = z.infer<typeof syncPayloadSchema>;
export type RemoveShopMemberInput = z.infer<typeof removeShopMemberSchema>;
