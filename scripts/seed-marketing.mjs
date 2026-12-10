#!/usr/bin/env node
// MARKETING variant of seed-demo.mjs: clean, neutral data used only to capture landing-page screenshots.
// Seeds a LOCAL Supabase with demo data by going through the same RPCs the app uses
// (setup_owner_shop, manage_product, record_inventory_movement, record_sale), so it also
// smoke-tests them. Refuses to run against anything but localhost.
//
//   npx supabase start
//   node scripts/seed-demo.mjs
//
// Env overrides: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY.
// Re-running is safe: users are reused, but a second shop/products set is skipped if the
// owner already has a shop.

import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";

const URL = process.env.SUPABASE_URL ?? "http://127.0.0.1:54321";
if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(URL)) {
  console.error(`Refusing to seed non-local URL: ${URL}`);
  process.exit(1);
}
// Public, well-known keys of the Supabase CLI local stack (not secrets).
const ANON =
  process.env.SUPABASE_ANON_KEY ??
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
const SERVICE =
  process.env.SUPABASE_SERVICE_ROLE_KEY ??
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";

const PASSWORD = "Demo12345!";
const OWNER = { email: "retail@demo.local", name: "Wanjiru Kamau" };
const STAFF = { email: "retail-staff@demo.local", name: "Brian Otieno" };

const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(URL, SERVICE, opts);

const must = (label, { data, error }) => {
  if (error) {
    console.error(`✗ ${label}: ${error.message}`);
    process.exit(1);
  }
  console.log(`✓ ${label}`);
  return data;
};

async function ensureUser({ email, name }) {
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password: PASSWORD,
    email_confirm: true,
    user_metadata: { full_name: name },
  });
  if (!error) {
    console.log(`✓ created user ${email}`);
    return data.user.id;
  }
  const { data: list } = await admin.auth.admin.listUsers({ perPage: 200 });
  const found = list?.users.find((u) => u.email === email);
  if (!found) must(`create user ${email}`, { error });
  console.log(`• user ${email} exists`);
  return found.id;
}

async function signIn(email) {
  const c = createClient(URL, ANON, opts);
  must(
    `sign in ${email}`,
    await c.auth.signInWithPassword({ email, password: PASSWORD }),
  );
  return c;
}

const ownerId = await ensureUser(OWNER);
const staffId = await ensureUser(STAFF);
const owner = await signIn(OWNER.email);

// ── Shop ────────────────────────────────────────────────────────────────
let { data: members } = await admin
  .from("shop_members")
  .select("shop_id")
  .eq("user_id", ownerId);
let shopId = members?.[0]?.shop_id;
const fresh = !shopId;
if (fresh) {
  must(
    "setup_owner_shop",
    await owner.rpc("setup_owner_shop", {
      p_user_id: ownerId,
      p_shop_name: "Kamau General Store",
      p_shop_address: "Nairobi, Kenya",
      p_full_name: OWNER.name,
    }),
  );
  ({ data: members } = await admin
    .from("shop_members")
    .select("shop_id")
    .eq("user_id", ownerId));
  shopId = members[0].shop_id;
}
console.log(`  shop_id = ${shopId}`);

// ── Staff membership (service role, mirrors the admin create-staff route) ──
await admin
  .from("shop_members")
  .upsert(
    { shop_id: shopId, user_id: staffId, role: "staff" },
    { onConflict: "shop_id,user_id" },
  )
  .then((r) => must("add staff membership", r));

if (!fresh) {
  console.log("Owner already had a shop: skipping products/stock/sales.");
  process.exit(0);
}

// ── Room ────────────────────────────────────────────────────────────────
const { data: rooms } = await admin
  .from("rooms")
  .select("id,name")
  .eq("shop_id", shopId);
const roomId = rooms[0].id;
console.log(`  room = ${rooms[0].name} (${roomId})`);

// ── Customers ───────────────────────────────────────────────────────────
const customers = [];
for (const name of ["Otieno Traders", "Mama Njeri"]) {
  const id = randomUUID();
  const r = await admin
    .from("customers")
    .insert({ id, shop_id: shopId, name })
    .select("id")
    .single();
  must(`customer ${name}`, r);
  customers.push(id);
}

// ── Products + opening stock ────────────────────────────────────────────
const catalog = [
  ["Phone Charger 20W", "ELC-CH-20", "Electronics", 1200, 5, null, 24],
  ["Wireless Earbuds", "ELC-EB-01", "Electronics", 2800, 3, null, 9],
  ["LED Bulb 12W", "HSE-LED-12", "Household", 350, 10, "12W", 40],
  ["Cooking Oil 5L", "GRC-OIL-5", "Groceries", 1450, 6, "5L", 3],
  ["Sugar 2kg", "GRC-SUG-2", "Groceries", 320, 10, "2kg", 30],
  ["Rice 5kg", "GRC-RIC-5", "Groceries", 780, 8, "5kg", 18],
  ["Padlock 50mm", "HWD-PAD-50", "Hardware", 450, 5, "50mm", 12],
  ["Extension Cable 5m", "ELC-EXT-5", "Electronics", 950, 4, "5m", 3],
  ["Cooking Pot Set", "HSE-POT-3", "Household", 3800, 2, null, 5],
  ["Notebook A4", "STN-NB-A4", "Stationery", 120, 20, "A4", 60],
  ["Water Bottle 1L", "HSE-WB-1", "Household", 250, 10, "1L", 15],
];
const products = [];
for (const [name, sku, category, price, min_stock, size, qty] of catalog) {
  const id = randomUUID();
  const product = {
    id,
    shop_id: shopId,
    room_id: roomId,
    name,
    sku,
    category,
    quantity: 0,
    min_stock,
    price,
    size,
    is_archived: false,
    updated_at: new Date().toISOString(),
  };
  must(
    `product ${sku}`,
    await owner.rpc("manage_product", { p_op: "INSERT", p_product: product }),
  );
  must(
    `  stock +${qty}`,
    await owner.rpc("record_inventory_movement", {
      p_movement: {
        id: randomUUID(),
        shop_id: shopId,
        product_id: id,
        location_id: roomId,
        movement_type: "RESTOCK",
        quantity: qty,
        reason: "Demo opening stock",
        metadata: {},
        idempotency_key: `seed-${id}`,
      },
    }),
  );
  products.push({ id, price, name });
}

// ── Sales (cash, M-Pesa, partial/debt) ──────────────────────────────────
async function sell(label, method, lines, { customer = null, paid, at } = {}) {
  const saleId = randomUUID();
  const total = lines.reduce((s, [p, q]) => s + p.price * q, 0);
  const sale = {
    id: saleId,
    shop_id: shopId,
    user_id: ownerId,
    total_amount: total,
    delivery_fee: 0,
    payment_method: method,
    delivery_address: null,
    customer_id: customer,
    amount_paid: paid ?? total,
    created_at: at ?? new Date().toISOString(),
    invoice_number: null,
  };
  const items = lines.map(([p, q]) => ({
    id: randomUUID(),
    sale_id: saleId,
    product_id: p.id,
    variant_id: null,
    room_id: roomId,
    quantity: q,
    unit_price: p.price,
    original_price: p.price,
    override_reason: null,
  }));
  must(
    `sale: ${label}`,
    await owner.rpc("record_sale", { p_sale: sale, p_items: items }),
  );
  return saleId;
}

const ago = (d, h = 10) => new Date(Date.now() - d * 864e5 + (h - 12) * 36e5).toISOString();
await sell("cash electronics", "cash", [[products[0], 2], [products[9], 4]], { at: ago(0, 9) });
await sell("mpesa hardware", "mpesa", [[products[6], 1]], { at: ago(0, 11) });
await sell("cash rims", "cash", [[products[9], 4]], { at: ago(1) });
await sell("mpesa tyre", "mpesa", [[products[1], 2], [products[4], 2]], { at: ago(1, 14) });
await sell("partial", "partial", [[products[8], 1]], { customer: customers[0], paid: 2000, at: ago(2) });
await sell("cash battery", "cash", [[products[5], 2]], { at: ago(3) });
await sell("mpesa", "mpesa", [[products[2], 1]], { at: ago(4) });
await sell("cash", "cash", [[products[3], 3]], { at: ago(5) });
await sell("cash", "cash", [[products[0], 1], [products[1], 1]], { at: ago(6) });
await sell("mpesa", "mpesa", [[products[7], 1]], { at: ago(8) });
await sell("cash", "cash", [[products[10], 1]], { at: ago(10) });
await sell("mpesa", "mpesa", [[products[4], 3]], { at: ago(13) });
await sell("cash", "cash", [[products[6], 1], [products[5], 1]], { at: ago(17) });
await sell("cash", "cash", [[products[9], 6]], { at: ago(21) });
await sell("mpesa", "mpesa", [[products[0], 2]], { at: ago(26) });

// Supplier + one received purchase, so the purchasing screens have real-looking rows.
await admin.from("shops").update({ purchasing_enabled: true }).eq("id", shopId);
const supplierId = must("supplier", await owner.rpc("save_supplier", { p_supplier: { shop_id: shopId, name: "Unity Wholesale Distributors", phone: "0700 000 111" } }));
must("received purchase", await owner.rpc("record_received_purchase", {
  p_purchase: { id: randomUUID(), shop_id: shopId, location_id: roomId, supplier_id: supplierId, invoice_number: "INV-1042" },
  p_items: [
    { product_id: products[0].id, quantity: 12, unit_cost: 900 },
    { product_id: products[4].id, quantity: 20, unit_cost: 250 },
  ],
  p_receipt_id: randomUUID(),
}));

console.log(`
Done. Log in at http://localhost:3000
  owner: ${OWNER.email} / ${PASSWORD}
  staff: ${STAFF.email} / ${PASSWORD}
Try: dashboard low-stock (Cooking Oil 5L), sales history, customer debt (Otieno Traders).`);
