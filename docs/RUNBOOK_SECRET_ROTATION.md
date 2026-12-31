# Rotasi rahasia (L1.5)

Yang ada sebelum dokumen ini: penjaga yang menolak nilai contoh di produksi. Yang tidak ada:
rotasi. Sebuah rahasia yang tidak pernah diganti adalah rahasia yang umurnya sama dengan
umur sistemnya.

Dokumen ini prosedurnya. Menjalankannya **PEMILIK: Anda** — setiap langkah menyentuh kotak
produksi, dan tidak satu pun bisa dikerjakan dari repo.

---

## Jadwal yang disarankan

| Rahasia                                    | Ritme                                                   | Kenapa segitu                                                                                                         |
| ------------------------------------------ | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `JWT_REFRESH_SECRET`                       | 90 hari, dan **segera** bila dicurigai bocor            | Memutus semua sesi. Biaya rotasi = semua orang login ulang                                                            |
| `INTERNAL_SERVICE_KEY`                     | 90 hari                                                 | Hanya antar-service; tidak ada pengguna yang merasakannya. **Mulus** lewat `INTERNAL_SERVICE_KEY_PREVIOUS` (di bawah) |
| Kunci S3 / object storage                  | 90 hari, dan **segera** bila dicurigai bocor            | Kunci yang pernah bocor tetap sah sampai dicabut                                                                      |
| `GRAFANA_ADMIN_PASSWORD`                   | 180 hari                                                | Loopback + tunnel; risikonya rendah tapi bukan nol                                                                    |
| Kredensial OTP (Zenziva)                   | saat penyedia memintanya, atau 180 hari                 | Mengganti ini memutus pendaftaran — lakukan di jam sepi                                                               |
| `PLAY_SERVICE_ACCOUNT_JSON`                | 365 hari                                                | Google merotasi kuncinya sendiri; yang penting cabut yang lama                                                        |
| Webhook alert                              | saat ada yang meninggalkan tim                          | Bukan rahasia bernilai tinggi, tapi ia mengirim ke ruang orang                                                        |
| `PROSPECT_DNC_HMAC_KEY`                    | **JANGAN PERNAH dirotasi**                              | Kunci daftar "jangan dihubungi" prospek B2B. Diganti = semua hash tersimpan tak cocok lagi dan bisnis yang menolak bisa masuk lagi. Dibuat otomatis oleh deploy bila kosong (`scripts/ensure-prospect-key.sh`); ikut tercadangkan bersama `.env` (`scripts/backup-env.sh`) dan **harus dipulihkan bersama `.env`** saat membangun ulang server: kunci yang hilang diam-diam merusak pencocokan daftar |

## Urutan yang benar untuk tiap rahasia

Aturannya sama untuk semuanya, dan urutannya yang membedakan rotasi dari pemadaman:

1. **Buat yang baru di penyedianya** — jangan cabut apa pun dulu.
2. **Tulis ke `.env` di VPS**, lewat `scripts/env-set.sh` (jangan editor: ia yang menjaga
   bentuk `KEY=VALUE` dan tidak menyentuh baris lain).
3. **Restart service yang membacanya.** `docker compose up -d <service>` — bukan `restart`,
   supaya kontainer dibuat ulang dengan env baru.
4. **Buktikan yang baru dipakai**: satu permintaan nyata yang hanya bisa berhasil dengan
   rahasia itu (login untuk JWT, unggah foto untuk S3, satu OTP untuk Zenziva).
5. **Baru cabut yang lama di penyedianya.** Langkah inilah yang biasanya dilewat, dan
   rahasia yang tidak dicabut bukan rahasia yang dirotasi — ia rahasia yang digandakan.
6. Catat tanggalnya di catatan rotasi (di luar repo, lihat bagian terakhir).

### Yang khusus per rahasia

- **`JWT_REFRESH_SECRET`** — tidak ada rotasi mulus: semua sesi yang beredar langsung tidak valid.
  Lakukan di jam sepi, dan beri tahu depot lebih dulu, karena setiap kasir dan kurir akan diminta
  masuk lagi di tengah shift kalau tidak.
- **`JWT_ACCESS_SECRET`** — di server tidak lagi menandatangani maupun memeriksa token masuk (temuan audit
  F-033), jadi menggantinya tidak mengeluarkan siapa pun dan tidak perlu jadwal. Kunci yang dipakai
  diturunkan dari `INTERNAL_SERVICE_KEY` di bawah.
- **`INTERNAL_SERVICE_KEY`** — kunci ini tinggal di server. Tiap service memegang kunci turunannya sendiri
  (`scripts/service-keys.cjs`, temuan audit F-010), dan deploy yang menulisnya. Jadi rotasi selalu lewat deploy,
  bukan `up -d` satu service:
  1. tulis kunci lama ke `INTERNAL_SERVICE_KEY_PREVIOUS` dan kunci baru ke `INTERNAL_SERVICE_KEY`
     (`bash scripts/env-set.sh INTERNAL_SERVICE_KEY_PREVIOUS <lama>`, lalu yang baru);
  2. deploy seperti biasa. Service yang sudah dibuat ulang menerima tanda tangan dari kunci baru **dan** kunci
     lama, jadi pemanggil yang belum diganti tetap dilayani. Arah sebaliknya tidak dijamin: pemanggil yang
     sudah baru ke service yang belum dibuat ulang mendapat 401. Satu `up -d` membuat ulang semuanya sekaligus,
     jadi jendelanya hitungan detik. Sweep dan outbox mengulang sendiri, tetapi panggilan langsung (misalnya
     cek harga saat memesan) tidak. Karena itu rotasi dilakukan setelah pukul 21.00 WIB, saat depot tutup;
  3. setelah **semua** service sehat, tunggu 15 menit (umur satu token masuk), lalu kosongkan
     `INTERNAL_SERVICE_KEY_PREVIOUS` dan deploy lagi — kunci lama berhenti berlaku. Kosong berarti tidak ada
     rotasi yang berjalan.

  Kunci penanda tangan token masuk (temuan audit F-033) ikut diturunkan dari kunci ini: auth-service memegang
  bagian privatnya, service lain hanya bagian publik. Jadi ia ikut berganti di sini. Tidak ada yang perlu
  masuk lagi: token lama tetap sah lewat kunci publik lama selama langkah 2, dan aplikasi mengambil token baru
  sendiri dengan refresh token, yang tidak memakai kunci ini.
- **Kunci S3** — berkas yang sudah diunggah tidak terpengaruh; yang berubah hanya kemampuan
  menulis yang baru. Cabut kunci lama SETELAH satu unggahan berhasil dengan yang baru.
- **Zenziva** — kanal OTP adalah pemblokir rilis (L2.1). Jangan merotasi ini pada hari yang
  sama dengan rilis.

## Setelah rotasi, periksa dua hal

```bash
bash scripts/env-doctor.sh          # bentuk .env masih sehat, tidak ada baris rusak
bash scripts/check-env-contract.mjs # tidak ada variabel yang dibaca tapi tak tervalidasi
```

Lalu buka satu layar yang memakainya. Sebuah rotasi yang tidak diuji dengan satu permintaan
nyata adalah rotasi yang baru ketahuan gagal saat pelanggan pertama mencoba masuk.

## Catatan rotasi — **PEMILIK: Anda**

Tabelnya (kapan tiap rahasia terakhir diganti, oleh siapa, dan apakah yang lama sudah dicabut)
**tidak disimpan di sini**: repo ini publik, dan tabel itu memberi tahu siapa pun rahasia mana yang
masih kunci lama (temuan audit F-011). Berkasnya `catatan-rotasi-kunci.md` di folder audit pribadi
pemilik. Pemeriksanya membaca berkas itu lewat `ROTATION_RUNBOOK`:

```bash
ROTATION_RUNBOOK=/jalur/ke/catatan-rotasi-kunci.md node scripts/check-launch-blockers.mjs
```

Tanpa berkas itu ia menjawab UNKNOWN, bukan lolos.

Kolom terakhir di tabel itu yang paling penting. Rahasia baru yang hidup berdampingan dengan yang
lama adalah dua rahasia, bukan satu yang diganti.
