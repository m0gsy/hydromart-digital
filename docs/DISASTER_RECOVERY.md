# Pemulihan bencana — kotaknya hilang seluruhnya

Dokumen ini untuk satu skenario: **VPS-nya tidak ada lagi.** Volume mati, VM terhapus, akun
di-suspend, ransomware. Bukan "satu service crash" — itu urusan watchdog dan restart policy.

Ditulis karena sampai 2026-08-31 prosedurnya hanya ada di kepala orang. `grep -rn 'into-prod'
docs/` cuma menemukan dua kalimat yang mengeluhkan bahwa ia tak pernah dilatih.

Baca sekali sekarang, saat tidak sedang terjadi. Yang kedua kalinya Anda akan membacanya
dengan tangan gemetar.

---

## Apa yang Anda punya, dan apa yang tidak

| Ada                                                                 | Di mana                                           | Sedalam apa                                                                                                              |
| ------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Dump seluruh cluster, tiap 6 jam (03, 09, 15, 21), terenkripsi (D8) | `s3://hydromart-backup/db/*.sql.gz.enc`           | 56 dump = 14 hari (`BACKUP_KEEP`)                                                                                        |
| `.env` terenkripsi, tiap malam 03:25                                | `s3://hydromart-backup/env/`                      | 14 malam                                                                                                                 |
| Berkas objek (foto PoD, bukti transfer, dll), tiap malam 03:40      | `s3://hydromart-backup/objects/<bucket>/`         | salinan `pod/` dan `payment-proof/` kedaluwarsa **395 hari** (12 bulan janji privasi + 1 bulan); sisanya tidak dipangkas |
| Kode                                                                | GitHub, `main`                                    | seluruh riwayat                                                                                                          |
| Image per commit                                                    | `ghcr.io/m0gsy/hydromart-digital-<service>:<sha>` | selama GHCR menyimpannya                                                                                                 |

**Yang TIDAK ada, dan harus Anda tahu sebelum mulai:**

- **Berkas objek kini disalin, tapi masih di penyedia yang sama.** `scripts/backup-objects.mjs`
  menyalin SEMUA bucket objek (auth, product, delivery, hr — customer dan payment ikut bucket
  auth) ke `s3://hydromart-backup/objects/<bucket>/` tiap malam 03:40, dan menyalakan
  versioning di bucket asalnya. Yang belum tertutup: salinan itu masih di BiznetGio.
  **Kehilangan AKUN NEO tetap kehilangan keduanya sekaligus.**
- **RPO 6 jam** (sebelum 17 Des 2026: 24 jam). Tidak ada WAL archiving. Kehilangan volume tepat sebelum
  dump berikutnya membuang sampai enam jam pesanan dan setoran kurir. Tidak ada cara memulihkannya.
- **RTO penuh belum pernah diukur.** Yang terukur: drill mingguan memulihkan dump terbaru ke kluster
  scratch di kotak yang sama — 21 Sep 2026, 131 MB dalam 14 detik (35 detik dengan verifikasi 16 database
  terhadap yang hidup). Itu bukan RTO: kotak baru, dekripsi env, penarikan image, dan pemulihan objek
  belum pernah diulang. Angka di bawah adalah urutan langkah, bukan janji durasi.

---

## Yang Anda butuhkan sebelum bisa mulai

1. **Kunci privat `.env`** — `hydromart-env-private.pem`. **Tidak ada di server, itu memang
   intinya.** Sejak D8 (24 Nov 2026) kunci yang sama juga satu-satunya pembuka setiap dump di
   luar kotak: tanpa ini, baik konfigurasinya maupun datanya tidak bisa dibuka.
2. **Kredensial NEO Object Storage** — untuk mengunduh dari `hydromart-backup`.
3. **Akses GitHub** — untuk kode dan image.
4. **Sebuah kotak baru** dengan Docker + Docker Compose v2.

Kalau nomor 1 hilang, berhenti dan baca bagian terakhir dokumen ini.

---

## Langkah

### 1. Ambil kedua artefak

Dari mesin mana pun yang punya kredensial NEO:

```bash
# Daftar apa yang ada, dan pilih malam yang Anda percayai
aws --endpoint-url https://nos.jkt-1.neo.id s3 ls s3://hydromart-backup/db/
aws --endpoint-url https://nos.jkt-1.neo.id s3 ls s3://hydromart-backup/env/

aws --endpoint-url https://nos.jkt-1.neo.id s3 cp s3://hydromart-backup/db/hydromart-<TANGGAL>.sql.gz.enc .
aws --endpoint-url https://nos.jkt-1.neo.id s3 cp s3://hydromart-backup/env/env-<TANGGAL>.enc .
```

Ambil `.env` dari malam **yang sama atau lebih baru** daripada dump-nya. Konfigurasi yang lebih
tua bisa menunjuk ke hal yang belum ada saat itu.

Objek `db/hydromart-<TANGGAL>.sql.gz` tanpa `.enc` adalah salinan polos yang dikirim sebelum D8;
masih bisa dipakai sampai habis umurnya, tanpa langkah dekripsi dump di bawah.

### 2. Buka `.env` dan dump-nya

```bash
openssl smime -decrypt -binary -inform DER -in env-<TANGGAL>.enc \
  -inkey hydromart-env-private.pem -out .env
openssl smime -decrypt -binary -inform DER -in hydromart-<TANGGAL>.sql.gz.enc \
  -inkey hydromart-env-private.pem -out hydromart-<TANGGAL>.sql.gz
gzip -t hydromart-<TANGGAL>.sql.gz
```

Kalau ini gagal, kunci privatnya salah dan tidak ada jalan lain — enkripsinya asimetris,
justru supaya kotak yang jatuh tidak membawa kunci pembukanya. Rinciannya (dan latihan membuka
salinan dari luar kotak): `DEPLOY.md`, "Offsite copies are encrypted (D8)".

Sertifikat publik yang dipakai kotak ada di repo (`ops/env-backup-public.pem`, dibuat 2026-09-25,
berlaku sampai 2036); pasangan pribadinya dibuat di laptop pemilik dan **harus dipindahkan ke
password manager** — bukan disimpan di laptop itu saja. Untuk membuktikan salinan malam ini ada dan
terbaca: **Actions → Deploy → mode `backup-env`**.

### 3. Siapkan kotak baru

```bash
git clone https://github.com/m0gsy/hydromart-digital.git hydromart
cd hydromart
cp /path/ke/.env .env
```

Periksa sebelum lanjut — nilai yang menunjuk ke mesin lama akan gagal diam-diam:

```bash
bash scripts/env-doctor.sh --inspect
grep -E '^(WEB_DOMAIN|API_DOMAIN|IMAGE_PREFIX)=' .env
```

### 4. Nyalakan hanya Postgres, lalu pulihkan

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d postgres
CONFIRM=RESTORE bash scripts/restore-db.sh --into-prod hydromart-<TANGGAL>.sql.gz
```

`--into-prod` menolak berjalan tanpa `CONFIRM=RESTORE`, dan mencetak durasinya di akhir. Angka
itu adalah RTO Anda yang sebenarnya — catat.

### 5. Nyalakan sisanya

```bash
bash scripts/deploy.sh --all
```

Dengan `IMAGE_PREFIX` terisi ini menarik image per-commit dan memakan menit. Tanpa itu ia
**membangun 19 image di kotak yang baru lahir** dan memakan puluhan menit — lihat "Registry
mode" di `DEPLOY.md`.

### 6. Kembalikan berkas objeknya

```bash
node scripts/backup-objects.mjs --restore --dry-run   # lihat dulu, selalu
node scripts/backup-objects.mjs --restore
```

Database memulihkan BARIS yang menunjuk ke foto; langkah ini memulihkan fotonya. Tanpa ini
setiap pesanan lama punya bukti pengantaran dan bukti transfer yang mengarah ke berkas yang
tidak ada — dan itu baru ketahuan saat ada sengketa, bukan hari ini.

`--restore` hanya menulis key yang **belum ada** di bucket hidup. Ia tidak pernah menimpa: kalau
bucket-nya hilang sebagian, salinan lama tidak boleh mengubur yang masih selamat.

### 7. Buktikan, jangan berasumsi

```bash
curl -s https://<API_DOMAIN>/health
bash scripts/smoke.sh
bash scripts/check-backup-freshness.sh
```

Yang terakhir penting: kotak baru belum punya cron. Jalankan
`bash scripts/install-host-cron.sh`, atau backup berikutnya tidak akan pernah terjadi dan
Anda akan mengulangi hari ini tanpa jaring.

---

## Lembar latihan saat pindah VPS

Keputusan pemilik 2026-09-25: latihan "kotak hilang seluruhnya" dijalankan **sekali, saat pindah VPS**, di
kotak baru **sebelum DNS dipindahkan**. Pindah VPS adalah satu-satunya kesempatan yang tak perlu
dibuat-buat. Isi kolom kanan sambil berjalan; selisih antara perkiraan dan kenyataan adalah temuannya.

| #   | Langkah (bagian di atas)                                                 | Mulai | Selesai | Durasi | Perkiraan | Lulus jika                                    |
| --- | ------------------------------------------------------------------------ | ----- | ------- | ------ | --------- | --------------------------------------------- |
| 1   | Ambil dump + `.env` terenkripsi dari bucket (langkah 1)                  |       |         |        | 5 mnt     | kedua berkas ada, ukuran wajar                |
| 2   | Buka `.env` dan dump dengan kunci privat dari password manager (2)       |       |         |        | 2 mnt     | `.env` terbaca; `env-doctor --inspect` bersih |
| 3   | Siapkan kotak: clone, `.env`, periksa nilai yang menunjuk mesin lama (3) |       |         |        | 15 mnt    | tak ada nilai menunjuk IP/host lama           |
| 4   | Postgres saja, lalu `restore-db.sh --into-prod` (4)                      |       |         |        | 10 mnt    | angka durasi tercetak; 16 database cocok      |
| 5   | `deploy.sh --all` dengan image dari registry (5)                         |       |         |        | 10 mnt    | semua container `healthy`                     |
| 6   | `backup-objects.mjs --restore` (6)                                       |       |         |        | 5 mnt     | jumlah objek sama dengan bucket lama          |
| 7   | `smoke.sh`, `check-backup-freshness.sh`, pasang cron (7)                 |       |         |        | 10 mnt    | smoke hijau; cron terpasang                   |
| 8   | Ubah DNS, tunggu propagasi, cek `/health` dari luar                      |       |         |        | 30 mnt    | Uptime hijau dari GitHub                      |
|     | **Total (RTO yang sebenarnya)**                                          |       |         |        | ~90 mnt   | dicatat di dokumen ini setelahnya             |

Setelah latihan: tulis total durasi di sini, langkah yang ternyata salah atau hilang, dan perbaiki
dokumen ini pada hari yang sama. Sebelum memulai, jalankan **Deploy → `restore-rehearsal`** (langkah 6
tanpa risiko: memulihkan beberapa objek ke prefix sementara dan membuktikan byte-nya sama).

---

## Kalau kunci privat `.env` hilang

**Sejak D8, dump di luar kotak terkunci dengan kunci yang sama.** Selama kotaknya masih ada,
dump di kotak itu (polos, tidak terenkripsi) masih bisa dipulihkan — datanya utuh. Kalau kotaknya
juga hilang, yang tersisa hanya salinan polos dari sebelum D8 yang belum habis umurnya; sesudah
itu datanya ikut hilang. Buat pasangan kunci baru (kepala `scripts/backup-env.sh`) dan ganti
`ops/env-backup-public.pem` hari itu juga, supaya salinan berikutnya bisa dibuka lagi.

Konfigurasinya harus dibangun ulang dari `.env.example` plus setiap kredensial dibuat baru: kunci
S3, rahasia JWT (semua sesi keluar), kredensial Zenziva, DSN Sentry, service account FCM.

Perkiraan jujur: setengah hari, dan setiap pelanggan harus login ulang.

**Itu sebabnya kunci privat itu disimpan di tempat yang selamat dari server.** Kalau saat
membaca ini Anda tidak yakin ada di mana, berhenti dan pastikan sekarang — bukan nanti.

---

## Insiden 14-17 Des 2026: apa yang terjadi, dan apa yang berubah

BiznetGio kena ransomware pada 14 Des 2026 (terdeteksi 06.45 WIB). VPS kita tidak hilang, tapi **beku**: port
22, 80 dan 443 menerima sambungan, namun SSH tidak pernah mengirim banner dan API tidak menjawab, selama
tiga hari. Portal, penyimpanan NEO dan dukungan ikut terganggu. Pelajarannya:

- **Setiap alarm ada di server yang sama.** Cron, `check-backup-freshness.sh`, Prometheus: semuanya ikut
  beku, dan tidak ada yang mengatakan "backup berhenti". Cron backup tidak berjalan 15 dan 16 Des.
- **Kunci bucket backup hanya ada di `.env` di server.** `.env` terenkripsi memang disalin, tapi ke bucket
  yang kuncinya ada di dalamnya: melingkar. Kunci itu akhirnya ditemukan karena SSH sempat menjawab sebentar.
- **Salinan kedua belum ada** (lihat bagian berikut), jadi mesin dan semua salinannya ada di satu penyedia.
- **Absen yang tertahan di HP** dihapus setelah 7 hari dan ditolak server setelah 24 jam; tiga hari mati
  sudah cukup untuk kehilangan keduanya.

Yang diubah (PR "disaster recovery"):

- Dump database, salinan offsite, dump AI web dan salinan penyedia kedua berjalan **tiap 6 jam**,
  retensi 56 dump (14 hari), pemeriksa kesegaran menganggap dump basi setelah 8 jam.
- **`.env` terenkripsi ikut ke penyedia kedua** (`scripts/backup-second-provider.sh`).
- **Pengawas dari luar server:** `.github/workflows/backup-watch.yml` + `scripts/offsite-watch.sh` membaca
  objek terbaru di bucket penyedia kedua dengan kunci baca-saja dari runner GitHub tiap 3 jam, lalu gagal dan
  memposting ke kanal ops bila terlalu tua. Hijau dengan catatan "belum dikonfigurasi" sampai variabelnya diisi:
  `BACKUP2_S3_ENDPOINT`, `BACKUP2_BUCKET`, `BACKUP2_S3_REGION` (variabel), `BACKUP2_WATCH_KEY_ID` dan
  `BACKUP2_WATCH_KEY` (secret, kunci yang hanya boleh `listFiles` dan `readFiles`).
- **Batas absen offline 14 hari**: antrean di HP (`offline-queue.ts`) dan jendela server
  (`offlineMaxAgeHours`, bawaan 14 hari). Absen yang lebih tua dari 10 menit tetap menunggu persetujuan HR.

**Status penyedia kedua per 17 Des 2026: berjalan** untuk database (`db/`, `db-aiweb/`), berkas (`objects-enc/`)
dan `.env` (`env/`), di bucket Backblaze `hydromart-backup2` (wilayah `us-east-005`, privat, semua versi
disimpan). Semuanya dienkripsi ke sertifikat pemilik sebelum keluar dari server, jadi Backblaze tidak bisa
membukanya, dan kebijakan privasi menyebutnya begitu. Salinan pertama terverifikasi baca-balik. Kunci di server
(`BACKUP2_*`) hanya bisa `listBuckets, listFiles, readFiles, writeFiles`: percobaan menghapus ditolak. Kunci
pengawas hanya bisa `listBuckets, listFiles`. Yang lama terhapus lewat aturan lifecycle
bucket (hanya bisa dipasang di konsol B2), dan kebijakan privasi menyebut angkanya, jadi ubah keduanya bersama:

| Awalan                                             | Disembunyikan | Lalu dihapus | Jumlah   |
| -------------------------------------------------- | ------------- | ------------ | -------- |
| `db/`, `db-aiweb/`, `env/`, `hydromart` (sisa uji) | 30 hari       | 30 hari      | 60 hari  |
| `objects-enc/`                                     | 370 hari      | 25 hari      | 395 hari |

Jeda sebelum dihapus itu disengaja: berkas yang **ditimpa** juga dihitung "disembunyikan", jadi pencuri kunci
server yang menimpa semua cadangan masih menyisakan versi aslinya selama itu. Berkas yang aslinya masih ada
disalin ulang sendiri setelah salinannya disembunyikan; yang aslinya sudah dihapus tidak.

**Absen yang sudah terlanjur ditolak** karena batas 24 jam masih ada di HP. Aplikasi sejak versi setelah
1.21.0 mengirimnya lagi sendiri, dan tombol "Kirim sekarang" mencoba lagi semua yang pernah ditolak.

**Kredensial yang harus ada di luar server**, di password manager dan satu tempat terpisah (flashdisk): login
Backblaze, kunci akses bucket backup NEO dan B2, dan `hydromart-env-private.pem`. Tanpa salah satunya,
salinan yang ada tidak bisa dibaca atau diambil.

**Latihan pulih.** Migrasi ke server baru setelah insiden ini adalah latihan pertama prosedur di atas. Catat
di sini durasinya per langkah setelah selesai.

---

## Yang belum ditutup, dan disebut supaya tidak jadi kejutan

- **Pemulihan berkas dari penyedia kedua belum pernah dijalankan penuh.** Tiap berkas tersimpan sebagai
  `objects-enc/<bucket>/<kunci>.<ukuran asli>.enc`. Mengembalikan semuanya butuh kunci privat, jadi dijalankan di
  mesin yang memegangnya, **bukan di server**, dengan `.env` produksi termuat (coba dulu dengan `--dry-run`; ia
  hanya mengisi berkas yang hilang, tidak pernah menimpa yang masih ada):

  ```bash
  ( . ./scripts/load-env.sh; . ./scripts/lib/second-provider.sh; second_provider_env
    BACKUP_OBJECTS_KEY=hydromart-env-private.pem node scripts/backup-objects.mjs --restore --dry-run )
  ```

  Satu berkas saja: unduh, lalu
  `openssl smime -decrypt -binary -inform DER -in foto.jpg.48213.enc -inkey hydromart-env-private.pem -out foto.jpg`.

  **Cara memasang penyedia kedua dari nol** (server baru, atau ganti penyedia). Keputusan pemilik 2026-09-25:
  Backblaze B2, dengan kunci yang **tidak bisa menghapus**. Sudah dijalankan sekali, 17 Des 2026:

  1. Di B2: bucket **privat** dengan **Object Lock** dan semua versi disimpan. Kunci aplikasi dibatasi ke bucket
     itu dengan `listBuckets,listFiles,readFiles,writeFiles`, **tanpa `deleteFiles`**. UI B2 tidak menawarkan
     kunci seperti itu, jadi lewat CLI: `b2 key create --bucket <bucket> <nama> <kemampuan>`. `readFiles` perlu
     karena `check-backup-freshness.sh` membaca dump kembali dari sana. Pangkas versi lama dengan lifecycle
     rule di konsol B2.
  2. Isi secret GitHub `ENV_SET_BLOCK`, lalu **Actions → Deploy → mode `env-set`**:
     `BACKUP2_OFFSITE_DEST=s3://<bucket>/db` (harus berakhiran `/db` supaya susunannya sama dengan bucket
     pertama, dan di situ pengawas mencari), `BACKUP2_S3_ENDPOINT=https://s3.<region>.backblazeb2.com`,
     `BACKUP2_S3_REGION=<region>`, `BACKUP2_S3_ACCESS_KEY_ID=…`, `BACKUP2_S3_SECRET_ACCESS_KEY=…`, dan
     **`BACKUP2_NO_DELETE=1`** (tanpa ini log berisi "prune failed" permanen).
  3. **Actions → Deploy → mode `backup-second`**: menyalin sekarang dan membuktikannya dengan baca-balik.

- **Kunci yang menulis backup juga bisa menghapusnya** — pada penyedia pertama. Tidak ada object-lock
  di bucket BiznetGio, dan ransomware dengan akses ke kotak bisa menghapus backup-nya juga. Penyedia
  kedua menutupnya, karena kuncinya tidak bisa menghapus.
- **Salinan objek ada, tapi belum pernah dipulihkan sungguhan.** `--restore` sudah ditulis dan
  sengaja menolak menimpa objek yang masih hidup, tapi belum pernah dijalankan di volume
  produksi.
- **Prosedur "kotak hilang seluruhnya" belum pernah dilatih.** Drill mingguan (Senin 04:30 WIB) membuktikan
  dump bisa dipulihkan dan cocok dengan basis data hidup; ia tidak membuktikan langkah 3–6 di atas.
  Pindah VPS adalah kesempatan yang sebenarnya untuk melatihnya — jalankan langkah 1–7 di kotak baru
  sebelum memindahkan DNS, dan catat durasinya di sini.
- **Salinan objek kedaluwarsa dengan sengaja.** Kebijakan privasi berjanji bukti pengantaran dan bukti
  transfer dihapus 12 bulan; salinan di bucket backup mengikuti dengan penyangga sebulan (aturan lifecycle
  dipasang `scripts/backup-objects.mjs`, tanpa satu pun panggilan delete). Pemulihan foto yang lebih tua dari
  itu memang tidak mungkin, dan itu benar.
