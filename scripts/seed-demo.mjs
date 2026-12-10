#!/usr/bin/env node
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
const OWNER = { email: "owner@demo.local", name: "Demo Owner" };
const STAFF = { email: "staff@demo.local", name: "Demo Staff" };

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
      p_shop_name: "Demo Tyres & Batteries",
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
for (const name of ["Walk-in Garage Ltd", "Mama Njeri"]) {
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
  ["Bridgestone 205/55R16", "TYR-BS-20555", "Tyres", 9500, 4, "205/55R16", 12],
  ["Michelin 195/65R15", "TYR-MI-19565", "Tyres", 8800, 4, "195/65R15", 8],
  ["Yokohama 225/45R17", "TYR-YK-22545", "Tyres", 12500, 2, "225/45R17", 5],
  ["Exide NS60 Battery", "BAT-EX-NS60", "Batteries", 11000, 3, null, 10],
  ["Amaron 65Ah Battery", "BAT-AM-65", "Batteries", 13500, 3, null, 6],
  ["Alloy Rim 16in (set)", "RIM-AL-16", "Rims", 28000, 1, "16in", 3],
  ["Low Stock Demo Tyre", "TYR-LOW-01", "Tyres", 7000, 5, "185/70R14", 2],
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
async function sell(label, method, lines, { customer = null, paid } = {}) {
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
    created_at: new Date().toISOString(),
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

await sell("cash, 2 tyres", "cash", [[products[0], 2]]);
await sell("M-Pesa, battery", "mpesa", [[products[3], 1]]);
await sell(
  "partial payment (debt)",
  "partial",
  [[products[5], 1]],
  { customer: customers[0], paid: 10000 },
);
const toVoid = await sell("sale to void", "cash", [[products[1], 1]]);
must(
  "void_sale",
  await owner.rpc("void_sale", { p_sale_id: toVoid, p_shop_id: shopId }),
);

console.log(`
Done. Log in at http://localhost:3000
  owner: ${OWNER.email} / ${PASSWORD}
  staff: ${STAFF.email} / ${PASSWORD}
Try: dashboard low-stock (Low Stock Demo Tyre), sales history, customer debt (Walk-in Garage Ltd).`);
