import { pbkdf2Sync, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const sourceUrl = "https://nphnnbodnbanvhhofpbz.supabase.co";
const password = process.env.LEGACY_SUPABASE_PASSWORD;
if (!password) throw new Error("LEGACY_SUPABASE_PASSWORD is required");

const clientSource = readFileSync("src/integrations/supabase/client.ts", "utf8");
const anonKey = clientSource.match(/eyJ[a-zA-Z0-9_.-]{80,}/)?.[0];
if (!anonKey) throw new Error("Supabase publishable key not found");

const request = async (path, init = {}, token = anonKey) => {
  const response = await fetch(`${sourceUrl}${path}`, {
    ...init,
    headers: { apikey: anonKey, Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
};

const login = await request("/auth/v1/token?grant_type=password", {
  method: "POST",
  body: JSON.stringify({ email: "mmxxnon@gmail.com", password }),
});
const token = login.access_token;
const currentUserId = login.user?.id;
if (!token || !currentUserId) throw new Error("Legacy login did not return a user session");

const tables = [
  "profiles", "user_roles", "services", "requests", "projects", "project_objects",
  "project_members", "company_accounts", "estimates", "estimate_line_items",
  "line_item_presets", "estimate_history", "estimate_send_log", "notes", "payments",
  "finance_entries", "notifications", "profit_snapshots", "employee_payouts",
  "estimate_participants", "work_examples",
];
const data = Object.fromEntries(await Promise.all(tables.map(async (table) => [
  table,
  await request(`/rest/v1/${table}?select=*`, {}, token),
])));

const sqlValue = (value) => {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return `'${text.replaceAll("'", "''")}'`;
};
const insert = (table, row, columns) => {
  const usable = columns.filter((column) => row[column] !== undefined);
  if (!usable.length) return "";
  return `INSERT OR IGNORE INTO ${table} (${usable.join(", ")}) VALUES (${usable.map((column) => sqlValue(row[column])).join(", ")});`;
};
const columns = {
  app_users: ["id", "email", "password_hash", "password_salt", "name", "phone", "created_at", "updated_at"],
  profiles: ["id", "user_id", "name", "phone", "created_at", "updated_at"],
  user_roles: ["id", "user_id", "role", "immutable", "assigned_by", "assigned_at"],
  services: ["id", "title", "description", "icon", "created_at"],
  requests: ["id", "user_id", "name", "phone", "service_type", "description", "status", "source", "address", "created_at", "updated_at"],
  projects: ["id", "title", "address", "request_id", "client_name", "client_phone", "client_email", "client_address", "source", "status", "created_by", "created_at", "updated_at"],
  project_objects: ["id", "project_id", "title", "address", "status", "created_at", "updated_at"],
  project_members: ["id", "project_id", "object_id", "user_id", "role", "payout_type", "fixed_amount", "percent_share", "created_at"],
  company_accounts: ["id", "name", "type", "balance", "currency", "created_at"],
  catalog_items: ["id", "name", "description", "unit", "base_price", "market_min", "market_max", "category", "tags", "synonyms", "complexity", "popularity_score", "is_hidden", "calc_default", "special_type", "created_by", "created_at", "updated_at"],
  estimates: ["id", "estimate_number", "title", "status", "client_name", "client_email", "client_phone", "client_address", "request_id", "project_id", "object_id", "version", "client_comment", "locked", "paid_amount", "currency", "exchange_rate", "global_discount_pct", "global_discount_amount", "global_tax_pct", "extra_fees", "extra_fees_description", "deposit_pct", "deposit_amount", "payment_method", "payment_recipient", "prepayment_confirmed", "prepayment_confirmed_at", "prepayment_confirmed_by", "subtotal", "tax_amount", "total", "balance_due", "valid_until", "payment_due_date", "created_at", "updated_at", "sent_at", "viewed_at", "approved_at", "public_token", "pdf_url", "created_by", "notes", "crm_lead_id", "crm_synced_at"],
  estimate_line_items: ["id", "estimate_id", "position", "item_type", "item_code", "description", "unit", "quantity", "unit_price", "labor_hours", "labor_rate", "cost_price", "markup_pct", "discount_pct", "tax_pct", "line_total", "catalog_item_id", "comment", "created_at", "updated_at"],
  estimate_history: ["id", "estimate_id", "action", "changed_by", "changed_at", "old_values", "new_values", "ip_address", "user_agent"],
  estimate_send_log: ["id", "estimate_id", "sent_to_email", "sent_at", "ip_address", "status"],
  notes: ["id", "entity_type", "entity_id", "author_id", "author_role", "note_type", "content", "created_at"],
  payments: ["id", "estimate_id", "project_id", "object_id", "account_id", "amount", "currency", "method", "recipient", "reference", "receipt_url", "status", "verified", "verified_by", "fees", "gross_amount", "net_amount", "created_by", "created_at", "confirmed_at", "confirmed_by", "updated_at"],
  finance_entries: ["id", "type", "amount", "currency", "source", "description", "estimate_id", "payment_id", "payout_id", "project_id", "object_id", "fees", "gross_amount", "net_amount", "converted_amount", "exchange_rate", "tags_json", "receipt_url", "reason", "approved_by", "requires_approval", "created_by", "created_at", "updated_at"],
  notifications: ["id", "user_id", "type", "title", "message", "payload_json", "status", "link", "created_at"],
  profit_snapshots: ["id", "object_id", "project_id", "revenue", "expenses", "net_profit", "reserve_amount", "distributable_amount", "period_start", "period_end", "created_at", "locked"],
  employee_payouts: ["id", "user_id", "project_id", "object_id", "snapshot_id", "amount", "status", "paid_at", "reference", "created_at"],
  estimate_participants: ["id", "estimate_id", "project_member_id", "user_id", "object_id", "role", "payout_type", "percent_share", "fixed_amount", "created_at"],
  work_examples: ["id", "title", "description", "before_image_url", "after_image_url", "category", "tags", "city", "is_published", "display_order", "created_at", "updated_at", "created_by"],
};

const profileById = new Map(data.profiles.map((profile) => [profile.id, profile]));
const allUserIds = new Set([
  ...data.profiles.map((profile) => profile.id),
  ...data.user_roles.map((role) => role.user_id),
  ...data.projects.map((row) => row.created_by),
  ...data.estimates.map((row) => row.created_by),
  ...data.requests.map((row) => row.user_id),
  ...data.project_members.map((row) => row.user_id),
  ...data.estimate_history.map((row) => row.changed_by),
  ...data.payments.flatMap((row) => [row.created_by, row.verified_by, row.confirmed_by]),
  ...data.estimate_participants.map((row) => row.user_id),
  ...data.notifications.map((row) => row.user_id),
  ...data.work_examples.map((row) => row.created_by),
].filter(Boolean));
const currentProfile = profileById.get(currentUserId) || {};
const salt = randomBytes(16).toString("base64");
const hash = pbkdf2Sync(password, salt, 100000, 32, "sha256").toString("base64");
const users = [...allUserIds].map((id) => ({
  id,
  email: id === currentUserId ? "mmxxnon@gmail.com" : `legacy-${id}@migrated.invalid`,
  password_hash: id === currentUserId ? hash : "!reset-required!",
  password_salt: id === currentUserId ? salt : "!reset-required!",
  name: profileById.get(id)?.full_name ?? profileById.get(id)?.name ?? null,
  phone: profileById.get(id)?.phone ?? null,
  created_at: profileById.get(id)?.created_at ?? new Date().toISOString(),
  updated_at: profileById.get(id)?.updated_at ?? new Date().toISOString(),
}));
const profiles = data.profiles.map((profile) => ({
  id: profile.id,
  user_id: profile.id,
  name: profile.full_name ?? profile.name ?? null,
  phone: profile.phone ?? null,
  created_at: profile.created_at,
  updated_at: profile.updated_at,
}));
const catalog = data.line_item_presets.map((row) => ({
  id: row.id,
  name: row.name,
  description: row.description ?? null,
  unit: row.unit ?? "шт",
  base_price: row.unit_price ?? 0,
  market_min: null,
  market_max: null,
  category: row.category ?? "Прочее",
  tags: "[]",
  synonyms: "[]",
  complexity: "low",
  popularity_score: 0,
  is_hidden: row.is_active === false ? 1 : 0,
  calc_default: null,
  special_type: null,
  created_by: null,
  created_at: row.created_at,
  updated_at: row.updated_at,
}));
const catalogIds = new Set(catalog.map((row) => row.id));
for (const item of data.estimate_line_items) {
  if (!catalogIds.has(item.catalog_item_id)) item.catalog_item_id = null;
}
for (const row of [...data.finance_entries, ...data.notifications]) {
  if (row.tags_json && typeof row.tags_json !== "string") row.tags_json = JSON.stringify(row.tags_json);
  if (row.payload_json && typeof row.payload_json !== "string") row.payload_json = JSON.stringify(row.payload_json);
}

// Remote D1 rejects SQL BEGIN/COMMIT. Every row has a stable primary key and
// is written with INSERT OR IGNORE, so a retry is safe if a network request
// stops before the file is fully processed.
const statements = ["PRAGMA foreign_keys = ON;"];
for (const row of users) statements.push(insert("app_users", row, columns.app_users));
for (const row of profiles) statements.push(insert("profiles", row, columns.profiles));
for (const row of data.user_roles) statements.push(insert("user_roles", { ...row, immutable: row.role === "super_admin" ? 1 : 0 }, columns.user_roles));
for (const row of data.services) statements.push(insert("services", row, columns.services));
for (const row of data.requests) statements.push(insert("requests", row, columns.requests));
for (const row of data.projects) statements.push(insert("projects", row, columns.projects));
for (const row of data.project_objects) statements.push(insert("project_objects", row, columns.project_objects));
for (const row of data.project_members) statements.push(insert("project_members", row, columns.project_members));
for (const row of data.company_accounts) statements.push(insert("company_accounts", row, columns.company_accounts));
for (const row of catalog) statements.push(insert("catalog_items", row, columns.catalog_items));
for (const row of data.estimates) statements.push(insert("estimates", row, columns.estimates));
for (const row of data.estimate_line_items) statements.push(insert("estimate_line_items", row, columns.estimate_line_items));
for (const table of ["estimate_history", "estimate_send_log", "notes", "payments", "finance_entries", "notifications", "profit_snapshots", "employee_payouts", "estimate_participants", "work_examples"]) {
  for (const row of data[table]) statements.push(insert(table, row, columns[table]));
}

const output = join(process.env.TEMP || process.cwd(), "electricpmr-d1-migration.sql");
writeFileSync(output, `${statements.filter(Boolean).join("\n")}\n`, { mode: 0o600 });
console.log(JSON.stringify({ output, userId: currentUserId, counts: Object.fromEntries(Object.entries(data).map(([table, rows]) => [table, rows.length])), generatedUsers: users.length, generatedCatalogItems: catalog.length }));
