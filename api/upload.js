// api/upload.js — Vercel Node serverless function (CommonJS, Node 18+).
// POST { order_code, image_base64, mime } -> JSON.
// Menjalankan ULANG keempat aturan validasi di server (jangan pernah percaya
// client), lalu menyimpan gambar ke Vercel Blob dan metadata ke DB SS terpisah.
// Aturan:
//   - mime harus image/jpeg | image/png | image/webp
//   - hasil decode base64 <= 1 MB (hard cap; client sudah mengompresi lebih dulu)
//   - masa upload maks 12 jam sejak order dibuat (orders.created_at, UTC
//     "YYYY-MM-DD HH:MM:SS"); lewat dari itu -> { ok:false, reason:'expired' }
//     dan garansi hangus. Batas inklusif: tepat 12 jam masih OK. created_at
//     kosong / tidak bisa diparse -> fail closed 'unavailable' + log.
//     Urutan cek (sama persis dengan validate.js): format -> ada -> status ->
//     garansi -> kedaluwarsa -> sudah diunggah.
//   - Blob key: ss-login/<ORDER_CODE>-<timestamp>.<ext>, access 'public'
//   - insert ke ss_logins (order_code UNIQUE); konflik UNIQUE ->
//     { ok:false, reason:'already_uploaded' }
//   - kegagalan lain -> log console.error + GENERIC { ok:false, reason:'unavailable' }
//     (tidak ada pesan error mentah ke client)
//   - rate limit ringan (best-effort, in-memory): maks ~20 percobaan upload per
//     order_code per jam.
// Sukses: { ok:true, order_code, blob_url }.
// Tidak ada nilai env / token / pesan error mentah yang pernah dikirim ke client.

const { createClient } = require("@libsql/client");
const { put } = require("@vercel/blob");

const ORDER_RE = /^BLK-\d{8}-[A-Z0-9]{6}$/;
const PAID_STATUSES = ["paid", "delivered", "completed"];
const SS_WINDOW_HOURS = 12;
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
// Expired iff umur order STRICTLY LEBIH dari 12 jam (tepat 12 jam masih OK).
function checkExpiry(createdAt, nowMs) {
  var createdMs = parseCreatedAtUtc(createdAt);
  if (createdMs === null) return { invalid: true };
  var expiresAtMs = createdMs + SS_WINDOW_MS;
  var remainingMs = expiresAtMs - nowMs;
  if (remainingMs < 0) return { expired: true, expiresAtMs: expiresAtMs };
  return { expired: false, expiresAtMs: expiresAtMs, remainingMs: remainingMs };
}
const ALLOWED_MIME = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};
const MAX_BYTES = 1024 * 1024; // 1 MB hard cap setelah decode
const RATE_LIMIT_MAX = 20; // percobaan per order_code per jam
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

// Best-effort, in-memory saja (reset tiap cold start / redeploy — wajar).
const attemptsByOrder = new Map(); // order_code -> [timestampMs, ...]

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
    return null;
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

function checkRateLimit(orderCode) {
  const now = Date.now();
  const list = (attemptsByOrder.get(orderCode) || []).filter(
    (t) => now - t < RATE_LIMIT_WINDOW_MS
  );
  if (list.length >= RATE_LIMIT_MAX) {
    attemptsByOrder.set(orderCode, list);
    return false;
  }
  list.push(now);
  attemptsByOrder.set(orderCode, list);
  return true;
}

async function lookupWarrantyDays(main, order) {
  if (order.variant_id !== null && order.variant_id !== undefined) {
    const r = await main.execute({
      sql: "SELECT warranty_days FROM variants WHERE id = ? LIMIT 1",
      args: [order.variant_id],
    });
    if (r.rows.length > 0) return r.rows[0].warranty_days;
  }
  if (order.variant_name) {
    const r = await main.execute({
      sql: "SELECT warranty_days FROM variants WHERE name = ? LIMIT 1",
      args: [order.variant_name],
    });
    if (r.rows.length > 0) return r.rows[0].warranty_days;
  }
  return null;
}

// Menjalankan ulang keenam aturan validate di server.
// Mengembalikan { ok:true, order } atau { ok:false, reason }.
async function validateOrderServerSide(orderCode) {
  // (1) Format
  if (!ORDER_RE.test(orderCode)) {
    console.error("[upload] invalid_format order_code=%s", orderCode);
    return { ok: false, reason: "invalid_format" };
  }

  let order;
  try {
    const main = getMainClient();
    const r = await main.execute({
      sql: "SELECT code, channel, buyer_id, product_name, variant_name, variant_id, status, created_at FROM orders WHERE code = ? LIMIT 1",
      args: [orderCode],
    });
    order = r.rows.length > 0 ? r.rows[0] : null;
  } catch (err) {
    console.error("[upload] main_db_error order_code=%s err=%s", orderCode, err && err.message);
    return { ok: false, reason: "unavailable" };
  }

  // (2) Order harus ada
  if (!order) {
    console.error("[upload] not_found order_code=%s", orderCode);
    return { ok: false, reason: "not_found" };
  }

  // (3) Status harus sudah dibayar / terkirim / selesai
  if (!PAID_STATUSES.includes(String(order.status || "").toLowerCase())) {
    console.error("[upload] not_paid order_code=%s status=%s", orderCode, order.status);
    return { ok: false, reason: "not_paid" };
  }

  // (4) Varian harus bergaransi
  let warrantyDays;
  try {
    const main = getMainClient();
    warrantyDays = await lookupWarrantyDays(main, order);
  } catch (err) {
    console.error("[upload] warranty_lookup_error order_code=%s err=%s", orderCode, err && err.message);
    return { ok: false, reason: "unavailable" };
  }
  if (warrantyDays === null || warrantyDays === undefined || Number(warrantyDays) <= 0) {
    console.error(
      "[upload] no_warranty order_code=%s variant_id=%s variant_name=%s warranty_days=%s",
      orderCode, order.variant_id, order.variant_name, warrantyDays
    );
    return { ok: false, reason: "no_warranty" };
  }

  // (5) Masa upload belum kedaluwarsa (maks 12 jam sejak order dibuat)
  var nowMs = Date.now();
  var expiry = checkExpiry(order.created_at, nowMs);
  if (expiry.invalid) {
    console.error("[upload] created_at_invalid order_code=%s created_at=%s (fail closed)", orderCode, order.created_at);
    return { ok: false, reason: "unavailable" };
  }
  if (expiry.expired) {
    console.error("[upload] expired order_code=%s created_at=%s age_ms=%d", orderCode, order.created_at, nowMs - parseCreatedAtUtc(order.created_at));
    return { ok: false, reason: "expired" };
  }

  // (6) Duplikat — FAIL CLOSED bila DB SS tidak tersedia
  const ss = getSsClient();
  if (!ss) {
    console.error("[upload] ss_db_env_missing order_code=%s (fail closed)", orderCode);
    return { ok: false, reason: "unavailable" };
  }
  try {
    const r = await ss.execute({
      sql: "SELECT 1 FROM ss_logins WHERE order_code = ? LIMIT 1",
      args: [orderCode],
    });
    if (r.rows.length > 0) {
      console.error("[upload] already_uploaded order_code=%s", orderCode);
      return { ok: false, reason: "already_uploaded" };
    }
  } catch (err) {
    console.error("[upload] ss_db_error order_code=%s err=%s (fail closed)", orderCode, err && err.message);
    return { ok: false, reason: "unavailable" };
  }

  return { ok: true, order };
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
  const mime = String((body && body.mime) || "").trim().toLowerCase();
  const imageBase64 = body && body.image_base64;

  // Rate limit ringan (best-effort) — dihitung sebelum kerja berat.
  if (!checkRateLimit(orderCode || "unknown")) {
    console.error("[upload] rate_limited order_code=%s", orderCode);
    return json(res, 200, { ok: false, reason: "unavailable" });
  }

  // Mime harus gambar yang diizinkan
  const ext = ALLOWED_MIME[mime];
  if (!ext) {
    console.error("[upload] invalid_mime order_code=%s mime=%s", orderCode, mime);
    return json(res, 200, { ok: false, reason: "unavailable" });
  }
  if (typeof imageBase64 !== "string" || imageBase64.length === 0) {
    console.error("[upload] missing_image order_code=%s", orderCode);
    return json(res, 200, { ok: false, reason: "unavailable" });
  }

  // Decode + hard cap 1 MB
  let buffer;
  try {
    buffer = Buffer.from(imageBase64, "base64");
  } catch (err) {
    console.error("[upload] base64_decode_error order_code=%s err=%s", orderCode, err && err.message);
    return json(res, 200, { ok: false, reason: "unavailable" });
  }
  if (buffer.length === 0 || buffer.length > MAX_BYTES) {
    console.error("[upload] image_too_large order_code=%s bytes=%d", orderCode, buffer.length);
    return json(res, 200, { ok: false, reason: "unavailable" });
  }

  // Validasi ulang keenam aturan di server (jangan percaya client)
  const check = await validateOrderServerSide(orderCode);
  if (!check.ok) {
    return json(res, 200, { ok: false, reason: check.reason });
  }
  const order = check.order;

  // Upload ke Vercel Blob
  const blobPath = "ss-login/" + orderCode + "-" + Date.now() + "." + ext;
  let blob;
  try {
    blob = await put(blobPath, buffer, {
      access: "public",
      contentType: mime,
    });
  } catch (err) {
    console.error("[upload] blob_error order_code=%s err=%s", orderCode, err && err.message);
    return json(res, 200, { ok: false, reason: "unavailable" });
  }

  // Simpan metadata ke DB SS. buyer_id dimasking (tampilkan sebagian saja).
  const buyerId = String(order.buyer_id || "");
  const buyerMasked =
    buyerId.length > 4
      ? buyerId.slice(0, 3) + "***" + buyerId.slice(-2)
      : buyerId
        ? "***"
        : "";
  try {
    const ss = getSsClient();
    await ss.execute({
      sql: "INSERT INTO ss_logins (order_code, blob_url, blob_path, product_name, variant_name, buyer_channel, buyer_masked) VALUES (?, ?, ?, ?, ?, ?, ?)",
      args: [
        orderCode,
        blob.url,
        blobPath,
        order.product_name || "",
        order.variant_name || "",
        order.channel || "",
        buyerMasked,
      ],
    });
  } catch (err) {
    const msg = String((err && err.message) || "");
    if (/UNIQUE constraint failed/i.test(msg)) {
      console.error("[upload] already_uploaded (race) order_code=%s", orderCode);
      return json(res, 200, { ok: false, reason: "already_uploaded" });
    }
    console.error("[upload] ss_insert_error order_code=%s err=%s", orderCode, err && err.message);
    return json(res, 200, { ok: false, reason: "unavailable" });
  }

  return json(res, 200, { ok: true, order_code: orderCode, blob_url: blob.url });
};
