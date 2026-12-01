// api/validate.js — Vercel Node serverless function (CommonJS, Node 18+).
// POST { order_code } -> JSON hasil validasi nomor order untuk upload SS Login.
// Aturan (berurutan, fail-closed):
//   1. format  /^BLK-\d{8}-[A-Z0-9]{6}$/  (normalisasi: trim + uppercase)
//      -> { ok:false, reason:'invalid_format' }
//   2. order ada di DB utama (blukutuk-bot) -> { ok:false, reason:'not_found' }
//   3. status IN ('paid','delivered','completed') -> { ok:false, reason:'not_paid' }
//   4. variants.warranty_days > 0 (join via orders.variant_id; fallback lookup
//      via orders.variant_name bila variant_id null/tidak dikenal; bila tetap
//      tidak dikenal -> dianggap tanpa garansi) -> { ok:false, reason:'no_warranty' }
//   5. masa upload belum kedaluwarsa: umur order (now - created_at) harus
//      <= 15 jam. Lewat dari itu -> { ok:false, reason:'expired' } dan
//      garansi dianggap hangus. created_at disimpan SQLite datetime('now')
//      = UTC "YYYY-MM-DD HH:MM:SS"; diparse sebagai UTC. Batas inklusif:
//      tepat 15 jam masih OK, 15 jam + 1 detik sudah expired. created_at
//      kosong / tidak bisa diparse -> fail closed 'unavailable' + log.
//   6. belum ada baris di ss_logins (DB SS terpisah) untuk order_code itu.
//      Bila env DB SS hilang / DB SS tidak bisa dihubungi: LOG server-side dan
//      FAIL CLOSED { ok:false, reason:'unavailable' } — jangan pernah loloskan
//      upload tanpa pengecekan duplikat. -> { ok:false, reason:'already_uploaded' }
// Sukses: { ok:true, order_code, product_name, variant_name, warranty_days,
//   expires_at (ISO UTC), remaining_seconds }.
// Urutan cek (sama persis dengan upload.js): format -> ada -> status ->
//   garansi -> kedaluwarsa -> sudah diunggah.
// Tidak ada nilai env / token / pesan error mentah yang pernah dikirim ke client.

const { createClient } = require("@libsql/client");

const ORDER_RE = /^BLK-\d{8}-[A-Z0-9]{6}$/;
const PAID_STATUSES = ["paid", "delivered", "completed"];
const SS_WINDOW_HOURS = 15;
const SS_WINDOW_MS = SS_WINDOW_HOURS * 60 * 60 * 1000;

// created_at dari Turso berbentuk "YYYY-MM-DD HH:MM:SS" (UTC, dari
// datetime('now')). Parse sebagai UTC; kembalikan ms epoch atau null bila
// kosong / tidak dikenali.
function parseCreatedAtUtc(value) {
  if (typeof value !== "string") return null;
  var s = value.trim();
  if (!s) return null;
  var m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d+)?$/.exec(s);
  if (m) {
    var ms = Date.UTC(
      Number(m[1]), Number(m[2]) - 1, Number(m[3]),
      Number(m[4]), Number(m[5]), Number(m[6])
    );
    return Number.isNaN(ms) ? null : ms;
  }
  var parsed = Date.parse(s);
  return Number.isNaN(parsed) ? null : parsed;
}

// { invalid:true } | { expired:true, expiresAtMs } |
// { expired:false, expiresAtMs, remainingMs }.
// Expired iff umur order STRICTLY LEBIH dari 15 jam (tepat 15 jam masih OK).
function checkExpiry(createdAt, nowMs) {
  var createdMs = parseCreatedAtUtc(createdAt);
  if (createdMs === null) return { invalid: true };
  var expiresAtMs = createdMs + SS_WINDOW_MS;
  var remainingMs = expiresAtMs - nowMs;
  if (remainingMs < 0) return { expired: true, expiresAtMs: expiresAtMs };
  return { expired: false, expiresAtMs: expiresAtMs, remainingMs: remainingMs };
}

let mainClient = null;
let ssClient = null;

function getMainClient() {
  if (!mainClient) {
    mainClient = createClient({
      url: process.env.TURSO_DATABASE_URL,
      authToken: process.env.TURSO_AUTH_TOKEN,
    });
  }
  return mainClient;
}

function getSsClient() {
  if (!process.env.SS_TURSO_URL || !process.env.SS_TURSO_TOKEN) {
    return null; // env DB SS belum diset -> pemanggil harus fail closed
  }
  if (!ssClient) {
    ssClient = createClient({
      url: process.env.SS_TURSO_URL,
      authToken: process.env.SS_TURSO_TOKEN,
    });
  }
  return ssClient;
}

function json(res, status, body) {
  res.status(status).setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

function normalize(code) {
  return String(code || "").trim().toUpperCase();
}

async function lookupWarrantyDays(main, order) {
  // 1) lewat variant_id (jalur utama)
  if (order.variant_id !== null && order.variant_id !== undefined) {
    const r = await main.execute({
      sql: "SELECT warranty_days FROM variants WHERE id = ? LIMIT 1",
      args: [order.variant_id],
    });
    if (r.rows.length > 0) return r.rows[0].warranty_days;
  }
  // 2) fallback lewat variant_name (bila variant_id null / tidak dikenal)
  if (order.variant_name) {
    const r = await main.execute({
      sql: "SELECT warranty_days FROM variants WHERE name = ? LIMIT 1",
      args: [order.variant_name],
    });
    if (r.rows.length > 0) return r.rows[0].warranty_days;
  }
  // 3) tetap tidak dikenal -> dianggap tanpa garansi
  return null;
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return json(res, 405, { ok: false, reason: "unavailable" });
  }

  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch (_e) {
      return json(res, 200, { ok: false, reason: "invalid_format" });
    }
  }
  const orderCode = normalize(body && body.order_code);

  // (1) Format
  if (!ORDER_RE.test(orderCode)) {
    console.error("[validate] invalid_format order_code=%s", orderCode);
    return json(res, 200, { ok: false, reason: "invalid_format" });
  }

  let order;
  try {
    const main = getMainClient();
    const r = await main.execute({
      sql: "SELECT code, product_name, variant_name, variant_id, status, created_at FROM orders WHERE code = ? LIMIT 1",
      args: [orderCode],
    });
    order = r.rows.length > 0 ? r.rows[0] : null;
  } catch (err) {
    console.error("[validate] main_db_error order_code=%s err=%s", orderCode, err && err.message);
    return json(res, 200, { ok: false, reason: "unavailable" });
  }

  // (2) Order harus ada
  if (!order) {
    console.error("[validate] not_found order_code=%s", orderCode);
    return json(res, 200, { ok: false, reason: "not_found" });
  }

  // (3) Status harus sudah dibayar / terkirim / selesai
  if (!PAID_STATUSES.includes(String(order.status || "").toLowerCase())) {
    console.error("[validate] not_paid order_code=%s status=%s", orderCode, order.status);
    return json(res, 200, { ok: false, reason: "not_paid" });
  }

  // (4) Varian harus bergaransi
  let warrantyDays;
  try {
    const main = getMainClient();
    warrantyDays = await lookupWarrantyDays(main, order);
  } catch (err) {
    console.error("[validate] warranty_lookup_error order_code=%s err=%s", orderCode, err && err.message);
    return json(res, 200, { ok: false, reason: "unavailable" });
  }
  if (warrantyDays === null || warrantyDays === undefined || Number(warrantyDays) <= 0) {
    console.error(
      "[validate] no_warranty order_code=%s variant_id=%s variant_name=%s warranty_days=%s",
      orderCode, order.variant_id, order.variant_name, warrantyDays
    );
    return json(res, 200, { ok: false, reason: "no_warranty" });
  }

  // (5) Masa upload belum kedaluwarsa (maks 15 jam sejak order dibuat)
  var nowMs = Date.now();
  var expiry = checkExpiry(order.created_at, nowMs);
  if (expiry.invalid) {
    console.error("[validate] created_at_invalid order_code=%s created_at=%s (fail closed)", orderCode, order.created_at);
    return json(res, 200, { ok: false, reason: "unavailable" });
  }
  if (expiry.expired) {
    console.error("[validate] expired order_code=%s created_at=%s age_ms=%d", orderCode, order.created_at, nowMs - parseCreatedAtUtc(order.created_at));
    return json(res, 200, { ok: false, reason: "expired" });
  }

  // (6) Belum pernah upload — FAIL CLOSED bila DB SS tidak tersedia
  const ss = getSsClient();
  if (!ss) {
    console.error("[validate] ss_db_env_missing order_code=%s (fail closed)", orderCode);
    return json(res, 200, { ok: false, reason: "unavailable" });
  }
  try {
    const r = await ss.execute({
      sql: "SELECT 1 FROM ss_logins WHERE order_code = ? LIMIT 1",
      args: [orderCode],
    });
    if (r.rows.length > 0) {
      console.error("[validate] already_uploaded order_code=%s", orderCode);
      return json(res, 200, { ok: false, reason: "already_uploaded" });
    }
  } catch (err) {
    console.error("[validate] ss_db_error order_code=%s err=%s (fail closed)", orderCode, err && err.message);
    return json(res, 200, { ok: false, reason: "unavailable" });
  }

  return json(res, 200, {
    ok: true,
    order_code: orderCode,
    product_name: order.product_name || "",
    variant_name: order.variant_name || "",
    warranty_days: Number(warrantyDays),
    expires_at: new Date(expiry.expiresAtMs).toISOString(),
    remaining_seconds: Math.max(0, Math.floor(expiry.remainingMs / 1000)),
  });
};
