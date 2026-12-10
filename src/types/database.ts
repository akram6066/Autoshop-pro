export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export interface Database {
  public: {
    Views: { [_ in never]: never };
    CompositeTypes: { [_ in never]: never };
    Tables: {
      shops: {
        Row: {
          id: string;
          name: string;
          address: string | null;
          phone: string | null;
          created_at: string;
          plan: string;
          billing_owner_id: string | null;
        };
        Insert: {
          id?: string;
          name: string;
          address?: string | null;
          phone?: string | null;
          created_at?: string;
          plan?: string;
          billing_owner_id?: string | null;
        };
        Update: {
          id?: string;
          name?: string;
          address?: string | null;
          created_at?: string;
          plan?: string;
          billing_owner_id?: string | null;
        };
        Relationships: [];
      };
      shop_members: {
        Row: {
          id: string;
          shop_id: string;
          user_id: string;
          role: "owner" | "staff";
          created_at: string;
        };
        Insert: {
          id?: string;
          shop_id: string;
          user_id: string;
          role?: "owner" | "staff";
          created_at?: string;
        };
        Update: {
          id?: string;
          shop_id?: string;
          user_id?: string;
          role?: "owner" | "staff";
          created_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "shop_members_shop_id_fkey";
            columns: ["shop_id"];
            isOneToOne: false;
            referencedRelation: "shops";
            referencedColumns: ["id"];
          },
        ];
      };
      categories: {
        Row: {
          id: string;
          owner_id: string;
          name: string;
          color: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          owner_id?: string;
          name: string;
          color?: string;
          created_at?: string;
        };
        Update: {
          id?: string;
          owner_id?: string;
          name?: string;
          color?: string;
          created_at?: string;
        };
        Relationships: [];
      };
      rooms: {
        Row: { id: string; shop_id: string; name: string; created_at: string };
        Insert: {
          id?: string;
          shop_id: string;
          name: string;
          created_at?: string;
        };
        Update: {
          id?: string;
          shop_id?: string;
          name?: string;
          created_at?: string;
        };
        Relationships: [];
      };
      shop_invites: {
        Row: {
          id: string;
          shop_id: string;
          email: string;
          role: "owner" | "staff";
          status: "pending" | "accepted" | "rejected";
          invited_by: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          shop_id: string;
          email: string;
          role: "owner" | "staff";
          status?: "pending" | "accepted" | "rejected";
          invited_by: string;
          created_at?: string;
        };
        Update: {
          id?: string;
          shop_id?: string;
          email?: string;
          role?: "owner" | "staff";
          status?: "pending" | "accepted" | "rejected";
          invited_by?: string;
          created_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "shop_invites_shop_id_fkey";
            columns: ["shop_id"];
            isOneToOne: false;
            referencedRelation: "shops";
            referencedColumns: ["id"];
          },
        ];
      };
      audit_logs: {
        Row: {
          id: string;
          shop_id: string | null;
          user_id: string | null;
          event_type: string;
          entity_type: string;
          entity_id: string;
          payload: Json;
          severity: string;
          ip_address: string | null;
          user_agent: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          shop_id?: string | null;
          user_id?: string | null;
          event_type: string;
          entity_type: string;
          entity_id: string;
          payload?: Json;
          severity?: string;
          ip_address?: string | null;
          user_agent?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          shop_id?: string | null;
          user_id?: string | null;
          event_type?: string;
          entity_type?: string;
          entity_id?: string;
          payload?: Json;
          severity?: string;
          ip_address?: string | null;
          user_agent?: string | null;
          created_at?: string;
        };
        Relationships: [];
      };
      system_health: {
        Row: {
          id: string;
          component: string;
          status: string;
          latency_ms: number | null;
          message: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          component: string;
          status: string;
          latency_ms?: number | null;
          message?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          component?: string;
          status?: string;
          latency_ms?: number | null;
          message?: string | null;
          created_at?: string;
        };
        Relationships: [];
      };
      profiles: {
        Row: {
          id: string;
          shop_id: string | null;
          full_name: string;
          role: "owner" | "staff";
          is_admin: boolean;
          created_at: string;
        };
        Insert: {
          id: string;
          shop_id?: string | null;
          full_name: string;
          role?: "owner" | "staff";
          is_admin?: boolean;
          created_at?: string;
        };
        Update: {
          id?: string;
          shop_id?: string | null;
          full_name?: string;
          role?: "owner" | "staff";
          is_admin?: boolean;
          created_at?: string;
        };
        Relationships: [];
      };
      products: {
        Row: {
          id: string;
          shop_id: string;
          room_id: string;
          name: string;
          sku: string;
          category: string;
          quantity: number;
          min_stock: number;
          price: number;
          size: string | null;
          is_archived?: boolean;
          archived_at?: string | null;
          archive_reason?: string | null;
          updated_at: string;
        };
        Insert: {
          id?: string;
          shop_id: string;
          room_id: string;
          name: string;
          sku: string;
          category: string;
          quantity?: number;
          min_stock?: number;
          price: number;
          size?: string | null;
          is_archived?: boolean;
          archived_at?: string | null;
          archive_reason?: string | null;
          updated_at?: string;
        };
        Update: {
          id?: string;
          shop_id?: string;
          room_id?: string;
          name?: string;
          sku?: string;
          category?: string;
          quantity?: number;
          min_stock?: number;
          price?: number;
          size?: string | null;
          is_archived?: boolean;
          archived_at?: string | null;
          archive_reason?: string | null;
          updated_at?: string;
        };
        Relationships: [];
      };
      customers: {
        Row: {
          id: string;
          shop_id: string;
          name: string;
          phone: string | null;
          balance: number;
          created_at: string;
        };
        Insert: {
          id?: string;
          shop_id: string;
          name: string;
          phone?: string | null;
          balance?: number;
          created_at?: string;
        };
        Update: {
          id?: string;
          shop_id?: string;
          name?: string;
          phone?: string | null;
          balance?: number;
          created_at?: string;
        };
        Relationships: [];
      };
      customer_payments: {
        Row: {
          id: string;
          shop_id: string;
          customer_id: string;
          amount: number;
          note: string | null;
          user_id: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          shop_id: string;
          customer_id: string;
          amount: number;
          note?: string | null;
          user_id: string;
          created_at?: string;
        };
        Update: {
          id?: string;
          shop_id?: string;
          customer_id?: string;
          amount?: number;
          note?: string | null;
          user_id?: string;
          created_at?: string;
        };
        Relationships: [];
      };
      customer_returns: {
        Row: {
          id: string;
          shop_id: string;
          customer_id: string | null;
          sale_id: string | null;
          sale_item_id: string | null;
          product_id: string | null;
          variant_id: string | null;
          room_id: string | null;
          quantity: number;
          unit_price: number;
          refund_amount: number;
          refund_method: string;
          reason: string | null;
          user_id: string | null;
          created_at: string;
          metadata: Json;
          idempotency_key: string | null;
        };
        Insert: {
          id?: string;
          shop_id: string;
          customer_id?: string | null;
          sale_id?: string | null;
          sale_item_id?: string | null;
          product_id?: string | null;
          variant_id?: string | null;
          room_id?: string | null;
          quantity: number;
          unit_price?: number;
          refund_amount?: number;
          refund_method?: string;
          reason?: string | null;
          user_id?: string | null;
          created_at?: string;
          metadata?: Json;
          idempotency_key?: string | null;
        };
        Update: {
          id?: string;
          shop_id?: string;
          customer_id?: string | null;
          sale_id?: string | null;
          sale_item_id?: string | null;
          product_id?: string | null;
          variant_id?: string | null;
          room_id?: string | null;
          quantity?: number;
          unit_price?: number;
          refund_amount?: number;
          refund_method?: string;
          reason?: string | null;
          user_id?: string | null;
          created_at?: string;
          metadata?: Json;
          idempotency_key?: string | null;
        };
        Relationships: [];
      };
      sales: {
        Row: {
          id: string;
          shop_id: string;
          user_id: string;
          total_amount: number;
          payment_method: string;
          delivery_address: string | null;
          /** NULL = not recorded (sale predates the column); 0 = no delivery fee. */
          delivery_fee: number | null;
          customer_id: string | null;
          amount_paid: number;
          synced: boolean;
          created_at: string;
          recorded_at: string | null;
          status: string;
          invoice_number: string | null;
        };
        Insert: {
          id?: string;
          shop_id: string;
          user_id: string;
          total_amount: number;
          payment_method?: string;
          delivery_address?: string | null;
          delivery_fee?: number | null;
          customer_id?: string | null;
          amount_paid?: number;
          synced?: boolean;
          created_at?: string;
          recorded_at?: string | null;
          status?: string;
          invoice_number?: string | null;
        };
        Update: {
          id?: string;
          shop_id?: string;
          user_id?: string;
          total_amount?: number;
          payment_method?: string;
          delivery_address?: string | null;
          delivery_fee?: number | null;
          customer_id?: string | null;
          amount_paid?: number;
          synced?: boolean;
          created_at?: string;
          recorded_at?: string | null;
          status?: string;
          invoice_number?: string | null;
        };
        Relationships: [];
      };
      sale_items: {
        Row: {
          id: string;
          sale_id: string;
          product_id: string;
          variant_id: string | null;
          room_id: string | null;
          quantity: number;
          returned_quantity: number;
          unit_price: number;
          original_price: number | null;
          override_reason: string | null;
        };
        Insert: {
          id?: string;
          sale_id: string;
          product_id: string;
          variant_id?: string | null;
          room_id?: string | null;
          quantity: number;
          returned_quantity?: number;
          unit_price: number;
          original_price?: number | null;
          override_reason?: string | null;
        };
        Update: {
          id?: string;
          sale_id?: string;
          product_id?: string;
          variant_id?: string | null;
          room_id?: string | null;
          quantity?: number;
          returned_quantity?: number;
          unit_price?: number;
          original_price?: number | null;
          override_reason?: string | null;
        };
        Relationships: [];
      };
      stock_movements: {
        Row: {
          id: string;
          shop_id: string;
          product_id: string;
          variant_id: string | null;
          type: "IN" | "OUT";
          delta: number;
          snapshot_qty: number;
          seq: number;
          device_id: string;
          reason: "sale" | "restock" | "adjustment" | "transfer";
          user_id: string;
          synced: boolean;
          conflict_flag: boolean;
          created_at: string;
        };
        Insert: {
          id?: string;
          shop_id: string;
          product_id: string;
          variant_id?: string | null;
          type: "IN" | "OUT";
          delta: number;
          snapshot_qty: number;
          seq?: number;
          device_id: string;
          reason: "sale" | "restock" | "adjustment" | "transfer";
          user_id: string;
          synced?: boolean;
          conflict_flag?: boolean;
          created_at?: string;
        };
        Update: {
          id?: string;
          shop_id?: string;
          product_id?: string;
          variant_id?: string | null;
          type?: "IN" | "OUT";
          delta?: number;
          snapshot_qty?: number;
          seq?: number;
          device_id?: string;
          reason?: "sale" | "restock" | "adjustment" | "transfer";
          user_id?: string;
          synced?: boolean;
          conflict_flag?: boolean;
          created_at?: string;
        };
        Relationships: [];
      };
      inventory_movements: {
        Row: {
          id: string;
          shop_id: string;
          product_id: string | null;
          variant_id: string | null;
          movement_type: string;
          quantity: number;
          quantity_before: number | null;
          quantity_after: number | null;
          from_location_id: string | null;
          to_location_id: string | null;
          reference_id: string | null;
          reference_type: string | null;
          performed_by: string | null;
          created_at: string;
          reason: string | null;
          metadata: Json;
          idempotency_key: string | null;
        };
        Insert: {
          id?: string;
          shop_id: string;
          product_id?: string | null;
          variant_id?: string | null;
          movement_type: string;
          quantity: number;
          quantity_before?: number | null;
          quantity_after?: number | null;
          from_location_id?: string | null;
          to_location_id?: string | null;
          reference_id?: string | null;
          reference_type?: string | null;
          performed_by?: string | null;
          created_at?: string;
          reason?: string | null;
          metadata?: Json;
          idempotency_key?: string | null;
        };
        Update: {
          id?: string;
          shop_id?: string;
          product_id?: string | null;
          variant_id?: string | null;
          movement_type?: string;
          quantity?: number;
          quantity_before?: number | null;
          quantity_after?: number | null;
          from_location_id?: string | null;
          to_location_id?: string | null;
          reference_id?: string | null;
          reference_type?: string | null;
          performed_by?: string | null;
          created_at?: string;
          reason?: string | null;
          metadata?: Json;
          idempotency_key?: string | null;
        };
        Relationships: [];
      };
      sync_queue: {
        Row: {
          id: string;
          shop_id: string;
          table_name: string;
          operation: "INSERT" | "UPDATE" | "DELETE";
          payload: Json;
          status: "pending" | "synced" | "failed";
          error: string | null;
          attempts: number;
          created_at: string;
        };
        Insert: {
          id?: string;
          shop_id: string;
          table_name: string;
          operation: "INSERT" | "UPDATE" | "DELETE";
          payload: Json;
          status?: "pending" | "synced" | "failed";
          error?: string | null;
          attempts?: number;
          created_at?: string;
        };
        Update: {
          id?: string;
          shop_id?: string;
          table_name?: string;
          operation?: "INSERT" | "UPDATE" | "DELETE";
          payload?: Json;
          status?: "pending" | "synced" | "failed";
          error?: string | null;
          attempts?: number;
          created_at?: string;
        };
        Relationships: [];
      };

      purchase_orders: {
        Row: {
          id: string;
          shop_id: string;
          supplier_name: string;
          status: "draft" | "received" | "partial" | "ordered" | "cancelled";
          received_by: string | null;
          received_at: string | null;
          synced: boolean;
          created_at: string;
        };
        Insert: {
          id?: string;
          shop_id: string;
          supplier_name: string;
          status?: "draft" | "received" | "partial" | "ordered" | "cancelled";
          received_by?: string | null;
          received_at?: string | null;
          synced?: boolean;
          created_at?: string;
        };
        Update: {
          id?: string;
          shop_id?: string;
          supplier_name?: string;
          status?: "draft" | "received" | "partial" | "ordered" | "cancelled";
          received_by?: string | null;
          received_at?: string | null;
          synced?: boolean;
          created_at?: string;
        };
        Relationships: [];
      };
      po_items: {
        Row: {
          id: string;
          po_id: string;
          product_id: string;
          qty_expected: number;
          qty_received: number;
          unit_cost: number;
        };
        Insert: {
          id?: string;
          po_id: string;
          product_id: string;
          qty_expected: number;
          qty_received?: number;
          unit_cost: number;
        };
        Update: {
          id?: string;
          po_id?: string;
          product_id?: string;
          qty_expected?: number;
          qty_received?: number;
          unit_cost?: number;
        };
        Relationships: [];
      };
      product_variants: {
        Row: {
          id: string;
          product_id: string;
          size: string;
          sku: string | null;
          price: number;
          quantity: number;
          min_stock: number;
          created_at: string;
        };
        Insert: {
          id?: string;
          product_id: string;
          size: string;
          sku?: string | null;
          price: number;
          quantity?: number;
          min_stock?: number;
          created_at?: string;
        };
        Update: {
          id?: string;
          product_id?: string;
          size?: string;
          sku?: string | null;
          price?: number;
          quantity?: number;
          min_stock?: number;
          created_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "product_variants_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
        ];
      };
      inventory_levels: {
        Row: {
          id: string;
          shop_id: string;
          room_id: string;
          product_id: string;
          variant_id: string | null;
          quantity: number;
          min_stock: number;
          updated_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
      stock_transfers: {
        Row: {
          id: string;
          from_shop_id: string;
          to_shop_id: string;
          from_room_id: string | null;
          to_room_id: string | null;
          user_id: string;
          transfer_date: string;
          reason: string;
          status: string;
          created_at: string;
          from_shop_name: string | null;
          to_shop_name: string | null;
          from_room_name: string | null;
          to_room_name: string | null;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
      stock_transfer_items: {
        Row: {
          id: string;
          transfer_id: string;
          product_id: string | null;
          variant_id: string | null;
          dest_product_id: string | null;
          dest_variant_id: string | null;
          quantity: number;
          product_name: string | null;
          variant_size: string | null;
          sku: string | null;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
      shop_notifications: {
        Row: {
          id: string;
          shop_id: string;
          title: string;
          message: string;
          is_read: boolean;
          created_at: string;
        };
        Insert: {
          id?: string;
          shop_id: string;
          title: string;
          message: string;
          is_read?: boolean;
          created_at?: string;
        };
        Update: {
          id?: string;
          shop_id?: string;
          title?: string;
          message?: string;
          is_read?: boolean;
          created_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "shop_notifications_shop_id_fkey";
            columns: ["shop_id"];
            isOneToOne: false;
            referencedRelation: "shops";
            referencedColumns: ["id"];
          },
        ];
      };
      subscription_plans: {
        Row: {
          id: string;
          name: string;
          display_name: string;
          price_kes: number;
          annual_discount_pct: number;
          trial_days: number;
          tier_rank: number;
          max_shops: number;
          max_products_per_shop: number;
          max_staff_per_shop: number;
          max_sales_per_month: number;
          max_rooms_per_shop: number;
          max_categories_per_owner: number;
          features: Json;
          is_self_service: boolean;
          is_active: boolean;
          archived_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
      subscriptions: {
        Row: {
          id: string;
          user_id: string;
          plan_id: string;
          pending_plan_id: string | null;
          pending_billing_cycle: "monthly" | "annual" | null;
          status: string;
          billing_cycle: "monthly" | "annual";
          trial_started_at: string | null;
          trial_ends_at: string | null;
          current_period_start: string | null;
          current_period_end: string | null;
          grace_ends_at: string | null;
          cancel_at_period_end: boolean;
          cancelled_at: string | null;
          suspended_at: string | null;
          suspension_reason: string | null;
          is_admin_override: boolean;
          billing_phone: string | null;
          auto_bill_at_end: boolean;
          trial_billing_initiated_at: string | null;
          period_paid_kes: number;
          credit_balance_kes: number;
          custom_limits: Json | null;
          version: number;
          notes: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [
          {
            foreignKeyName: "subscriptions_plan_id_fkey";
            columns: ["plan_id"];
            isOneToOne: false;
            referencedRelation: "subscription_plans";
            referencedColumns: ["id"];
          },
        ];
      };
      mpesa_payments: {
        Row: {
          id: string;
          account_ref: string | null;
          user_id: string | null;
          subscription_id: string | null;
          idempotency_key: string | null;
          checkout_request_id: string | null;
          merchant_request_id: string | null;
          target_plan_id: string | null;
          target_plan_name: string | null;
          billing_cycle: string | null;
          intent_type: string;
          list_price_kes: number | null;
          proration_credit_kes: number;
          amount_kes: number;
          phone_number: string;
          phone_sha256: string | null;
          mpesa_receipt_number: string | null;
          status: string;
          push_state: string;
          hold_reason: string | null;
          result_code: number | null;
          result_desc: string | null;
          verified_at: string | null;
          verified_result_code: number | null;
          verification_source: string | null;
          last_verify_at: string | null;
          verify_attempts: number;
          callback_payload: Json | null;
          created_at: string;
          completed_at: string | null;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
      trial_eligibility: {
        Row: {
          id: string;
          user_id: string | null;
          email_hmac: string;
          phone_hmac: string | null;
          pepper_version: number;
          first_trial_plan_name: string;
          trial_started_at: string;
          trial_ends_at: string;
          expires_at: string;
          created_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
      subscription_events: {
        Row: {
          id: string;
          account_ref: string;
          subscription_id: string | null;
          user_id: string | null;
          event_type: string;
          from_status: string | null;
          to_status: string;
          from_plan_id: string | null;
          to_plan_id: string | null;
          actor_type: string;
          actor_id: string | null;
          payment_id: string | null;
          idempotency_key: string | null;
          metadata: Json;
          created_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
      billing_invoices: {
        Row: {
          id: string;
          invoice_number: string;
          account_ref: string;
          user_id: string | null;
          subscription_id: string | null;
          payment_id: string | null;
          plan_name: string;
          plan_display_name: string;
          billing_cycle: "monthly" | "annual";
          period_start: string;
          period_end: string;
          subtotal_kes: number;
          credit_applied_kes: number;
          total_paid_kes: number;
          mpesa_receipt_number: string | null;
          status: "paid" | "void" | "refunded" | "partially_refunded";
          issued_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
      billing_refunds: {
        Row: {
          id: string;
          account_ref: string;
          payment_id: string;
          invoice_id: string | null;
          user_id: string | null;
          amount_kes: number;
          reason: string;
          mpesa_reversal_ref: string | null;
          status: "requested" | "approved" | "completed" | "rejected";
          entitlement_action: "none" | "revoke_period" | "shorten_period";
          requested_by: string | null;
          approved_by: string | null;
          created_at: string;
          completed_at: string | null;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
      billing_credit_ledger: {
        Row: {
          id: string;
          account_ref: string;
          user_id: string | null;
          subscription_id: string | null;
          delta_kes: number;
          balance_after_kes: number;
          entry_type: string;
          payment_id: string | null;
          invoice_id: string | null;
          refund_id: string | null;
          idempotency_key: string;
          reason: string;
          metadata: Json;
          created_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
    };
    Functions: {
      nairobi_month_start: {
        Args: { p_ts?: string };
        Returns: string;
      };
      resolve_user_entitlement: {
        Args: { p_user_id?: string };
        Returns: {
          user_id: string | null;
          subscription_id: string | null;
          raw_status: string;
          effective_status: string;
          subscribed_plan_name: string;
          effective_plan_name: string;
          effective_plan_display_name: string;
          tier_rank: number;
          is_paid_entitled: boolean;
          in_grace_period: boolean;
          is_suspended: boolean;
          can_write: boolean;
          is_admin_override: boolean;
          billing_cycle: string;
          trial_ends_at: string | null;
          current_period_start: string | null;
          current_period_end: string | null;
          grace_ends_at: string | null;
          cancel_at_period_end: boolean;
          pending_plan_name: string | null;
          credit_balance_kes: number;
          max_shops: number;
          max_products_per_shop: number;
          max_staff_per_shop: number;
          max_sales_per_month: number;
          max_rooms_per_shop: number;
          max_categories_per_owner: number;
          features: Json;
          quota_month_start: string;
          quota_timezone: string;
        }[];
      };
      resolve_shop_entitlement: {
        Args: { p_shop_id: string };
        Returns: {
          shop_id: string;
          billing_owner_id: string | null;
          subscription_id: string | null;
          raw_status: string;
          effective_status: string;
          subscribed_plan_name: string;
          effective_plan_name: string;
          effective_plan_display_name: string;
          tier_rank: number;
          is_paid_entitled: boolean;
          in_grace_period: boolean;
          is_suspended: boolean;
          can_write: boolean;
          is_admin_override: boolean;
          billing_cycle: string | null;
          trial_ends_at: string | null;
          current_period_start: string | null;
          current_period_end: string | null;
          grace_ends_at: string | null;
          cancel_at_period_end: boolean;
          pending_plan_name: string | null;
          credit_balance_kes: number;
          max_shops: number;
          max_products_per_shop: number;
          max_staff_per_shop: number;
          max_sales_per_month: number;
          max_rooms_per_shop: number;
          max_categories_per_owner: number;
          features: Json;
          quota_month_start: string;
          quota_timezone: string;
        }[];
      };
      shop_has_feature: {
        Args: { p_shop_id: string; p_feature: string };
        Returns: boolean;
      };
      create_additional_shop: {
        Args: { p_name: string; p_address?: string | null };
        Returns: Json;
      };
      expire_stale_subscriptions: {
        Args: Record<string, never>;
        Returns: number;
      };
      owner_delete_shop: {
        Args: { p_shop_id: string };
        Returns: undefined;
      };
      update_shop_details: {
        Args: {
          p_shop_id: string;
          p_name: string;
          p_address?: string | null;
          p_phone?: string | null;
        };
        Returns: Database["public"]["Tables"]["shops"]["Row"];
      };
      set_shop_phone: {
        Args: { p_shop_id: string; p_phone: string | null };
        Returns: string | null;
      };
      setup_owner_shop: {
        Args: {
          p_user_id: string;
          p_shop_name: string;
          p_shop_address: string | null;
          p_full_name: string;
        };
        Returns: string;
      };
      seed_default_categories: {
        Args: { p_shop_id: string };
        Returns: undefined;
      };
      apply_stock_deltas: {
        Args: { p_product_id: string };
        Returns: undefined;
      };
      record_sale: {
        Args: { p_sale: Json; p_items: Json };
        Returns: string;
      };
      record_customer_payment: {
        Args: { p_payment: Json };
        Returns: string;
      };
      create_product_variants: {
        Args: { p_variants: Json };
        Returns: number;
      };
      update_product_variant: {
        Args: { p_variant_id: string; p_changes: Json };
        Returns: Json;
      };
      delete_product_variant: {
        Args: { p_variant_id: string };
        Returns: boolean;
      };
      get_product_analytics: {
        Args: {
          p_shop_id: string;
          p_from: string;
          p_to: string;
          p_limit?: number;
        };
        Returns: {
          product_id: string;
          product_name: string;
          category: string;
          units_sold: number;
          revenue: number;
        }[];
      };
      get_product_size_analytics: {
        Args: {
          p_shop_id: string;
          p_product_id: string;
          p_from: string;
          p_to: string;
        };
        Returns: {
          variant_id: string | null;
          size: string;
          sku: string | null;
          current_stock: number;
          min_stock: number;
          units_sold: number;
          revenue: number;
        }[];
      };
      get_low_stock_products: {
        Args: { p_shop_id: string };
        Returns: {
          id: string;
          name: string;
          sku: string;
          quantity: number;
          min_stock: number;
          room_id: string;
          category: string;
        }[];
      };
      get_sales_summary: {
        Args: { p_shop_id: string; p_from: string; p_to: string };
        Returns: { date: string; total_revenue: number; order_count: number }[];
      };
      get_sales_with_staff: {
        Args: {
          p_shop_id: string;
          p_offset?: number;
          p_limit?: number;
          p_start_date?: string;
          p_end_date?: string;
          p_search?: string;
        };
        Returns: {
          id: string;
          total_amount: number;
          payment_method: string;
          created_at: string;
          staff_name: string;
          total_count: number;
          status: string;
          amount_paid: number;
          delivery_address: string | null;
          invoice_number: string | null;
        }[];
      };
      get_my_permissions: {
        Args: { p_shop_id: string };
        Returns: Record<string, boolean>;
      };
      get_member_permissions: {
        Args: { p_shop_id: string };
        Returns: {
          user_id: string;
          role: string;
          permissions: Record<string, boolean>;
        }[];
      };
      set_member_permissions: {
        Args: {
          p_shop_id: string;
          p_user_id: string;
          p_permissions: Record<string, boolean>;
        };
        Returns: Record<string, boolean>;
      };
      get_shop_team: {
        Args: { p_shop_id: string };
        Returns: {
          user_id: string;
          full_name: string;
          role: string;
          joined_at: string;
        }[];
      };
      remove_staff_member: {
        Args: { p_shop_id: string; p_user_id: string };
        Returns: undefined;
      };
      auth_shop_id: {
        Args: Record<string, never>;
        Returns: string;
      };
      auth_role: {
        Args: Record<string, never>;
        Returns: string;
      };
      auth_shop_ids: {
        Args: Record<string, never>;
        Returns: string[];
      };
      auth_role_in_shop: {
        Args: { p_shop_id: string };
        Returns: string;
      };
      switch_active_shop: {
        Args: { p_shop_id: string };
        Returns: undefined;
      };
      refresh_sales_summary: {
        Args: Record<string, never>;
        Returns: undefined;
      };
      create_shop_invite: {
        Args: { p_shop_id: string; p_email: string; p_role: "owner" | "staff" };
        Returns: string;
      };
      manage_customer: {
        Args: { p_op: string; p_customer: Json };
        Returns: string;
      };
      process_customer_return: {
        Args: { p_return: Json };
        Returns: string;
      };
      manage_product: {
        Args: { p_op: string; p_product: Json };
        Returns: string;
      };
      bulk_delete_products: {
        Args: { p_shop_id: string; p_product_ids: string[] };
        Returns: string[];
      };
      record_stock_movement: {
        Args: { p_movement: Json };
        Returns: string;
      };
      record_inventory_movement: {
        Args: { p_movement: Json };
        Returns: string;
      };
      log_audit_event: {
        Args: {
          p_shop_id: string | null;
          p_event_type: string;
          p_entity_type: string;
          p_entity_id: string;
          p_payload: Json;
          p_severity: string;
        };
        Returns: undefined;
      };
      log_security_event: {
        Args: { p_event_type: string; p_payload: Json; p_severity: string };
        Returns: undefined;
      };
      accept_shop_invite: {
        Args: { p_invite_id: string };
        Returns: string;
      };
      reject_shop_invite: {
        Args: { p_invite_id: string };
        Returns: undefined;
      };
      check_is_owner_by_email: {
        Args: { p_email: string };
        Returns: boolean;
      };
      void_sale: {
        Args: { p_sale_id: string; p_shop_id: string };
        Returns: undefined;
      };
      execute_inventory_transfer: {
        Args: {
          p_source_product_id: string;
          p_variant_id: string | null;
          p_dest_shop_id: string;
          p_dest_room_id: string;
          p_quantity: number;
          p_transfer_date?: string | null;
        };
        Returns: string;
      };
      transfer_stock: {
        Args: {
          p_transfer_id: string;
          p_source_product_id: string;
          p_variant_id: string | null;
          p_from_room_id: string | null;
          p_dest_shop_id: string;
          p_dest_room_id: string;
          p_quantity: number;
          p_reason?: string | null;
          p_transfer_date?: string | null;
        };
        Returns: string;
      };
      preview_stock_transfer: {
        Args: {
          p_source_product_id: string;
          p_variant_id: string | null;
          p_from_room_id: string | null;
          p_dest_shop_id: string;
          p_dest_room_id: string;
        };
        Returns: Json;
      };
    };
    Enums: {
      user_role: "owner" | "staff";
      product_category: "tire" | "battery" | "rim";
      movement_type: "IN" | "OUT";
      movement_reason: "sale" | "restock" | "adjustment" | "transfer";
      po_status: "draft" | "received" | "partial" | "ordered" | "cancelled";
    };
  };
}

export type Tables<T extends keyof Database["public"]["Tables"]> =
  Database["public"]["Tables"][T]["Row"];

export type Enums<T extends keyof Database["public"]["Enums"]> =
  Database["public"]["Enums"][T];
