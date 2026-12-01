-- schema-ss-login.sql — Skema database Turso TERPISAH "blukutuk-ss-login".
-- Metadata upload screenshot login. Gambar TIDAK PERNAH disimpan di DB ini —
-- gambar disimpan di Vercel Blob, DB ini hanya menyimpan URL/path-nya.
-- Jalankan: turso db shell blukutuk-ss-login < schema-ss-login.sql

CREATE TABLE IF NOT EXISTS ss_logins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_code TEXT NOT NULL UNIQUE,
  blob_url TEXT NOT NULL,
  blob_path TEXT NOT NULL,
  product_name TEXT NOT NULL DEFAULT '',
  variant_name TEXT NOT NULL DEFAULT '',
  buyer_channel TEXT NOT NULL DEFAULT '',
  buyer_masked TEXT NOT NULL DEFAULT '',
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Index dibuat SETELAH tabel (jangan digabung dalam satu batch dengan
-- pembuatan kolom — pelajaran ronde 7c).
CREATE INDEX IF NOT EXISTS idx_ss_logins_uploaded_at ON ss_logins(uploaded_at DESC);
