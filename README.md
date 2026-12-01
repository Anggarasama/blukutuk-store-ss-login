# SS Login Upload — Blukutuk³ Store

Halaman upload screenshot login untuk klaim garansi pesanan Blukutuk³ Store.

- Pembeli membuka link dari pesan pengiriman akun, misalnya
  `https://blukutuk-store-ss-login.vercel.app/?order=BLK-20261130-T5D7NC`
- **Langkah 1:** cek nomor order (harus sudah dibayar, varian bergaransi,
  dan belum pernah upload).
- **Langkah 2:** pilih foto screenshot → foto dikompresi di browser
  (sisi terpanjang maks 1280px, JPEG kualitas 0.82, target ±500 KB) →
  upload.
- Gambar disimpan di **Vercel Blob**, metadata disimpan di database Turso
  **terpisah** `blukutuk-ss-login`. Gambar **tidak pernah** masuk database.

## Cara pasang (manual, ikuti urutan)

### (a) Buat database Turso `blukutuk-ss-login`

1. Buka [turso.tech](https://turso.tech) → login → **Create Database**.
2. Nama database: `blukutuk-ss-login`. Kalau ditanya group/lokasi, pilih
   **Singapore** (sama dengan database utama bot).
3. Buat **database token** untuk database baru ini (dashboard Turso →
   database `blukutuk-ss-login` → buat token). Catat URL database
   (`libsql://...`) dan tokennya — ini jadi `SS_TURSO_URL` dan
   `SS_TURSO_TOKEN` nanti.
4. Jalankan skema tabelnya (dari folder ini, dengan Turso CLI sudah login):
   ```bash
   turso db shell blukutuk-ss-login < schema-ss-login.sql
   ```
   Pastikan tidak ada error dan tabel `ss_logins` terbentuk.

### (b) Buat repo GitHub dan push folder ini

1. Buat repo baru di GitHub, misalnya `Anggarasama/blukutuk-store-ss-login`
   (boleh private).
2. Push seluruh isi folder ini ke branch `main` repo tersebut.

### (c) Buat project Vercel dari repo itu

1. Buka [vercel.com](https://vercel.com) → **Add New → Project** →
   pilih repo `blukutuk-store-ss-login`.
2. **Framework Preset: Other** (tidak ada build — halaman statis +
   serverless functions saja).
3. Deploy sekali (deploy pertama boleh gagal dulu karena env belum diisi,
   tidak apa-apa).

### (d) Buat Blob store dan ambil tokennya

1. Di project Vercel ini → tab **Storage** → **Create** → pilih **Blob**.
2. Setelah store dibuat, Vercel menampilkan `BLOB_READ_WRITE_TOKEN`.
   Salin token itu ke **Settings → Environment Variables** project ini
   (nama variabel: `BLOB_READ_WRITE_TOKEN`).
   > Kalau token tidak muncul otomatis di Environment Variables, tambahkan
   > manual dengan nama yang sama.

### (e) Tambahkan 4 environment variable lainnya

Di **Settings → Environment Variables** (scope: Production):

| Variabel | Nilai dari mana |
| --- | --- |
| `TURSO_DATABASE_URL` | Database **utama** bot (`blukutuk-bot`) — nilai yang sama dengan yang sudah dipakai bot |
| `TURSO_AUTH_TOKEN` | Token database **utama** bot — nilai yang sama dengan yang sudah dipakai bot |
| `SS_TURSO_URL` | URL database baru `blukutuk-ss-login` (langkah a) |
| `SS_TURSO_TOKEN` | Token database baru `blukutuk-ss-login` (langkah a) |

Jangan pernah menulis nilai token di chat, di repo, atau di file `.env`
yang ikut ter-commit. File `.env.example` di folder ini hanya berisi
nama variabel, tanpa nilai.

### (f) Redeploy

Setelah semua env variable terisi: **Deployments → ⋯ → Redeploy**
deploy terbaru, atau push commit kosong ke `main`.

### (g) Tes

1. Buka `https://blukutuk-store-ss-login.vercel.app/?order=BLK-20261130-T5D7NC`
   → harus **lolos validasi** (pesanan delivered, garansi 5 hari) dan
   masuk ke langkah upload.
2. Buka `https://blukutuk-store-ss-login.vercel.app/?order=BLK-20261130-XES68C`
   → harus **gagal** dengan pesan "Produk ini tidak memiliki garansi"
   (varian garansi 0 hari).
3. Coba upload satu screenshot untuk order tes → harus muncul layar
   "Screenshot Diterima". Cek di Blob store Vercel (file
   `ss-login/BLK-...-<timestamp>.jpg` muncul) dan di database SS
   (baris baru di tabel `ss_logins`).
4. Coba upload lagi untuk order yang sama → harus ditolak
   ("Screenshot untuk pesanan ini sudah pernah diunggah").

## Batas paket gratis (Vercel Blob Hobby)

- **1 GB** penyimpanan, **10 GB** transfer/bulan, **2.000** advanced
  operations/bulan.
- Halaman ini mengompresi foto ke ±500 KB, jadi ±2.000 screenshot muat
  dalam 1 GB. Kalau mendekati penuh, hapus file lama di Blob store atau
  naikkan paket.

## File-file di folder ini

| File | Isi |
| --- | --- |
| `index.html` | Halaman upload (statis, mobile-first, tanpa library eksternal) |
| `api/validate.js` | Serverless function: validasi nomor order |
| `api/upload.js` | Serverless function: validasi ulang + simpan ke Blob + DB SS |
| `package.json` | Dependensi: `@libsql/client`, `@vercel/blob` |
| `vercel.json` | `{"framework": null}` — tanpa build |
| `schema-ss-login.sql` | Skema tabel `ss_logins` (DB Turso terpisah) |
| `.env.example` | Nama environment variable saja (tanpa nilai) |

## Catatan keamanan

- Semua pesan error ke pembeli dibuat generik — tidak ada pesan error
  mentah, nama supplier, atau ID internal yang bocor ke client.
- Upload selalu divalidasi ulang di server; hasil validasi client tidak
  pernah dipercaya.
- Kalau database SS tidak bisa dihubungi, validasi **gagal tertutup**
  (`unavailable`) — upload tidak pernah lolos tanpa pengecekan duplikat.
- 1 nomor order = maks 1 foto. Upload kedua untuk order yang sama ditolak.
