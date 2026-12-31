# Apa yang dilakukan saat alert menyala

[RUNBOOK_ONCALL.md](RUNBOOK_ONCALL.md) menjawab **siapa** yang dibangunkan dan seberapa cepat. Dokumen ini
menjawab **apa yang dilakukan** — per alert, dengan perintah yang benar-benar ada di repo. Jam dua pagi
bukan waktu untuk menemukan bahwa "restart" bukan jawabannya.

Situs dibanjiri kunjungan palsu punya dokumennya sendiri: [RUNBOOK_DDOS.md](RUNBOOK_DDOS.md).

Baca sekali sekarang. Yang menentukan hasilnya hampir selalu urutan: **lihat dulu, baru sentuh**.

---

## 0. Sebelum apa pun

```bash
ssh hydromart@<vps>                       # kunci milik Anda sendiri, bukan VPS_SSH_KEY milik CI
cd ~/hydromart
DC="docker compose -f docker-compose.yml -f docker-compose.prod.yml --profile tls"
$DC ps                                    # siapa berjalan, siapa sehat
ls -t .deploy/incident-*.log | head -3    # laporan watchdog: exit code, OOMKilled, 40 baris log terakhir
git log --oneline -3; cat .deploy/last-good-sha .deploy/prev-sha
```

Tiga pertanyaan yang menyaring hampir semuanya:

1. **Apakah ada deploy dalam satu jam terakhir?** Kalau ya, tersangka pertama adalah rilis itu, dan
   jalan keluarnya `bash scripts/rollback.sh` (menarik image commit sebelumnya — sekitar satu menit;
   hanya kode, migrasi tidak ikut mundur).
2. **Apakah satu service, atau semuanya?** Semuanya berarti Postgres, disk, memori host, atau Caddy — bukan
   kode.
3. **Apakah uangnya aman?** Kalau alert menyangkut pembayaran, berhenti dan baca bagian
   [PaymentConfirmFailing](#paymentconfirmfailing) sebelum menekan apa pun.

**Data orang ikut terbuka, atau mungkin?** Mulai [RUNBOOK_DATA_BREACH.md](RUNBOOK_DATA_BREACH.md) sekarang juga: batas
3 x 24 jam dihitung sejak Anda tahu.

**Yang tidak pernah dilakukan:** `docker compose down -v` (menghapus volume Postgres), `docker volume rm`,
menghapus berkas di `/var/backups`, dan merestart Postgres dengan container aplikasi masih menulis.

---

## Situs tak terjangkau dari luar (workflow **Uptime** merah, atau pelanggan yang melapor)

Alarm di kotak tidak akan bicara kalau kotaknya yang hilang — inilah kenapa ada pemeriksaan dari luar.

1. Dari laptop/ponsel di jaringan lain: `curl -sS -m 15 -o /dev/null -w '%{http_code}\n' https://api.hydromart-digital.com/health`
   dan halaman webnya. Bedakan: **timeout** (jaringan/VPS), **502/503** (Caddy hidup, di belakangnya mati),
   **kesalahan sertifikat** (lihat `scripts/check-tls-expiry.sh`).
2. `ssh` gagal juga → VPS atau penyedia bermasalah. Buka konsol penyedia (BiznetGio) dan lihat status mesin;
   boot ulang dari sana bila perlu. `restart: unless-stopped` menyalakan lagi semuanya, dan `watchdog.sh`
   menyusul dalam lima menit untuk yang tertinggal.
3. Mesin hilang seluruhnya (volume mati, akun ditangguhkan) → [DISASTER_RECOVERY.md](DISASTER_RECOVERY.md).
4. `ssh` berhasil tapi situs mati: `$DC ps caddy gateway web`; `$DC logs --tail 80 caddy`. Caddy sehat tapi
   gateway tidak → bagian service di bawah. Caddy yang `unhealthy`: `$DC restart caddy`.

## ServiceDown / ServiceCrashLooping

```bash
$DC ps <service>
$DC logs --tail 120 <service>              # nama service = label {{service}} tanpa "-service"
docker inspect -f '{{.State.ExitCode}} {{.State.OOMKilled}}' $($DC ps -q <service>)
```

- **OOMKilled=true** → lihat [ContainerOOMKilled](#containeroomkilled).
- Mati tepat setelah deploy → `bash scripts/rollback.sh`, lalu cari sebabnya dengan tenang.
- Log menyebut koneksi database habis (`P2024`, "too many clients") → [PostgresConnectionsNearMax](#postgres).
- Log menyebut variabel env / validasi config → env di `.env` berubah atau hilang: `bash scripts/env-doctor.sh --inspect`.
- Berhenti tanpa sebab (Exited 0) → `bash scripts/watchdog.sh` menjalankannya lagi dan menulis laporan insiden.

Menyalakan satu service: `$DC up -d <service>` (bukan `restart` bila image atau env berubah).

## HighErrorRate / HighLatencyP95 / EventLoopLagHigh

Label `service` menyebut siapa. `$DC logs --tail 200 <service>` — cari galat yang berulang, bukan yang
terakhir. Tanyakan: apakah **Postgres** lambat (`docker exec $($DC ps -q postgres) psql -U hydromart -c "select state, count(*) from pg_stat_activity group by 1"`),
apakah service **yang dipanggilnya** yang mati (order → product/depot/payment), atau apakah baru saja
ada deploy. Tanpa sebab lain yang jelas dalam 15 menit: rollback.

`HighLatencyP95` dihitung gabungan semua rute; sebelum rollback, lihat rute mana yang lambat (Prometheus
hanya mendengar di loopback box):

```bash
curl -s http://127.0.0.1:9090/api/v1/query --data-urlencode \
  'query=topk(5, histogram_quantile(0.95, sum by (route, le)(rate(http_request_duration_seconds_bucket{service="<service>"}[5m]))))'
```

Rute wajah hr (`attendance/check-in`, `check-out`, `me/face`, enroll) tidak ikut dihitung: semuanya menunggu
API wajah NEO, dan 1–2 detik memang normalnya.

`HighErrorRate` juga tidak menghitung 503 dari rute daftar wajah (`me/face/enroll`, `employees/:id/face/enroll`):
saat NEO mati itu penolakan yang disengaja, dan gangguannya punya alert sendiri,
[ServiceDegraded](#servicedegraded) `face-engine`. 500 di rute itu, atau 503 di rute lain, tetap dihitung.

## ServiceDegraded

Service hidup, tapi berjalan tanpa sesuatu yang dibutuhkannya; label `reason` menyebut apa.

- **`face-engine`** (hr-service): API wajah NEO (BiznetGio) tidak menjawab. Absen masuk/pulang tetap tercatat
  PENDING untuk diputus HR, juga absen karyawan yang belum punya data wajah; daftar wajah ditolak dengan pesan
  "Sistem pengenal wajah sedang gangguan". Tidak ada yang perlu di-deploy: cek kuota/akun NEO di portal
  BiznetGio atau hubungi dukungan BiznetGio. hr-service mengirim satu pesan saat NEO mulai gagal; alert ini
  RESOLVED sendiri begitu NEO menjawab lagi. Setelah itu minta karyawan yang tadi gagal daftar wajah (atau
  menghapus data wajahnya) mendaftar lagi. Pesan per percobaan sengaja tidak dikirim (27 Nov 2026).
- **`region-asset`** (customer-service): `regions.json` tidak terbaca; langkahnya ada di deskripsi alert.
- **`unnamed-service-call`** (semua service): tidak ada yang rusak. Sebuah service memakai rute untuk orang yang
  tidak menyebut namanya di `@InternalCallers` (temuan audit F-033). Panggilannya tetap dilayani. Cari barisnya di log
  service itu (`docker logs --since 1h hydromart-<service>-1 | grep "does not name it"`), lalu tambahkan nama pemanggil
  di atas rutenya. Alert hilang saat service mulai ulang.
- **`audit-trail`** (semua service): sebuah service tidak bisa menyimpan catatan aktivitas ke auth-service
  (auth mati, kunci internal salah/kosong, atau lambat). Gejalanya dua: baris yang gagal ditulis ke log service
  (`Audit entry "..." was NOT recorded`, dicoba lagi 2 dan 10 detik), dan tindakan UANG (refund, pencairan, harga,
  voucher, tutup buku, gaji; daftarnya `REFUSE_FIRST` di `packages/platform/src/nest/audit-rules.ts`) dijawab
  **503 "Catatan aktivitas sedang tidak bisa disimpan, jadi perubahan ini belum dilakukan. Coba lagi sebentar."**
  dan tidak dilakukan. Penjualan di konter, setoran kurir, absen, dan semua tindakan pelanggan tidak pernah ditolak.
  Langkah: (1) pulihkan auth-service dulu (`docker compose ps auth`, lalu `docker logs --since 15m hydromart-auth-1`);
  alert RESOLVED sendiri begitu satu baris berhasil disimpan. (2) Hanya kalau auth tidak bisa pulih cepat dan sebuah
  refund/pencairan harus jalan sekarang: **tuas darurat** `AUDIT_REFUSE_FIRST=off` untuk service yang bersangkutan,
  mis. `ENV_SET_BLOCK="AUDIT_REFUSE_FIRST=off" bash scripts/env-set.sh payment payout`. Tindakan uang lalu berjalan dan
  barisnya ditulis sesudahnya (kalau auth masih mati, hanya tertulis di log service). Kembalikan ke `on`
  (`ENV_SET_BLOCK="AUDIT_REFUSE_FIRST=on" bash scripts/env-set.sh payment payout`) begitu catatan pulih; log startup
  service menulis peringatan selama tuas ini `off`. Catatan 4xx dari auth (bukan gangguan) tidak pernah menolak tindakan,
  hanya menyalakan alert ini.

## Postgres

`PostgresDown`, `PostgresConnectionsNearMax`, `PostgresDeadlocks`.

```bash
$DC ps postgres; $DC logs --tail 100 postgres
df -h /                                    # disk penuh = Postgres berhenti menulis SEBELUM 100%
```

- **Down**: jangan hapus volume. Disk penuh? → [DiskSpaceLow](#diskspacelow). Bukan? `$DC up -d postgres`,
  tunggu `healthy`, lalu `bash scripts/watchdog.sh` untuk service yang ikut jatuh.
- **Koneksi hampir habis**: setiap service dibatasi `DB_POOL` (5) dan server mengizinkan 150; angka tinggi
  berarti ada yang membocorkan koneksi atau ada alat yang membuka banyak sesi. Lihat siapa:
  `select usename, datname, count(*) from pg_stat_activity group by 1,2 order by 3 desc;`.
- **Deadlock**: satu-dua sebulan tidak berbahaya (transaksi diulang); berulang berarti urutan kunci di
  `reserveAtomic` (depot-service) dilanggar oleh perubahan baru.
- Data rusak atau hilang: **berhenti**, jangan menulis lagi, [DISASTER_RECOVERY.md](DISASTER_RECOVERY.md) dan
  `scripts/restore-db.sh`.

## DiskSpaceLow

Disk yang sama memuat Postgres, semua dump, semua image dan TSDB Prometheus — penuh berarti data, bukan
hanya uptime, terancam.

```bash
df -h /; docker system df
bash scripts/docker-gc.sh --old-images     # image tak terpakai yang ditarik >48 jam lalu + cache; aman, tidak menyentuh volume
du -sh /var/backups/* ~/backups 2>/dev/null
```

Dump dipangkas ke 56 berkas (14 hari, empat kali sehari) oleh `backup-db.sh`; log kontainer dibatasi 50 MB × 3 (`ops/docker-daemon.json`).
Kalau masih penuh setelah `docker-gc.sh --old-images`, ukur sebelum menghapus: `docker system df -v`. Naikkan disk sebelum
`DiskSpaceLow` menjadi 5%.

## HostMemoryLow / ContainerOOMKilled

```bash
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' | sort -k2 -h | tail -5
free -h
```

`ContainerOOMKilled` berarti satu container menabrak `mem_limit` di `docker-compose.prod.yml` — bocor, atau
plafonnya terlalu rendah untuk beban baru. Naikkan plafon hanya setelah memastikan ia bukan kebocoran
(memorinya naik terus antar restart). Host yang kehabisan memori: swap 4 GB harus ada (`swapon --show`).

## NoOrdersCreated

Menyala bila lima jam berturut-turut, diperiksa 12:00–20:00 WIB, tidak ada satu pun `POST /orders/checkout`,
`/orders/walk-in` atau `/machine/orders/wa` (pesanan WhatsApp). **Semua service bisa sehat dan bisnis tetap berhenti.**

1. **Apakah depotnya memang tutup?** (hari libur di `holidays`, jam operasional kosong.) Kalau ya, ini bukan insiden.
2. Buka aplikasi pelanggan dari luar dan coba pesan. Gagal → ikuti [Situs tak terjangkau](#situs-tak-terjangkau-dari-luar-workflow-uptime-merah-atau-pelanggan-yang-melapor)
   atau [CheckoutFailing](#checkoutfailing).
3. Berhasil, tapi pelanggan tak menemukan depot / metode bayar: `bash scripts/go-live-report.sh` (baca-saja) —
   depot tanpa jam buka atau tanpa tujuan pembayaran adalah penyebab yang paling sering.

## CheckoutFailing

`>5%` percobaan checkout menjawab 5xx. `ORDER_INSUFFICIENT_STOCK` adalah 422, **bukan** 5xx — stok habis tidak
memicu alert ini.

```bash
$DC logs --tail 200 order | grep -iE "error|responded 4|responded 5"
```

Order-service membaca katalog (product), harga dan stok (depot), promo, dan loyalty lewat HTTP: yang
**mereka** kembalikan (429 dari rate limit internal, 5xx) tampil sebagai `INTERNAL_ERROR` di sini. Tanyakan
service di belakangnya, bukan hanya order. Setelah deploy → rollback.

## PaymentConfirmFailing

**Kaki uang.** Penjualan tercatat, pembayaran belum: selisih kas yang baru ketahuan berhari-hari kemudian.

- **Jangan mengonfirmasi ulang secara membabi buta.** Konfirmasi bersifat idempoten per pembayaran, tapi
  yang sedang dicari adalah _mengapa_ gagal.
- `$DC logs --tail 200 payment` dan `... order`; konfirmasi memanggil `internal-confirm` di order-service.
- Layar **Antrean efek pesanan** (HQ) memperlihatkan baris `PENDING` yang menahan uang atau stok; sweep
  `orders/outbox/internal/process` (tiap 10 menit) mencobanya lagi sendiri begitu penyebabnya pulih.
- Setelah pulih: cocokkan di rekonsiliasi depot bahwa jumlahnya sama dengan yang dipegang kasir.

## SchedulerSweepsSilent

Scheduler hidup tapi tidak menyapu apa pun selama sejam.

```bash
$DC ps scheduler; $DC logs --tail 60 scheduler
```

Buka `/hq/health`: sweep yang tidak pernah melapor tampil `NEVER RUN`, yang macet `OVERDUE`. Penyebab umum:
kunci scheduler tidak cocok dengan service (setelah rotasi), atau `ADMIN_SERVICE_HOST` tak terisi.
`node scripts/service-keys.cjs && $DC up -d` menulis ulang kunci tiap service dari `.env` dan membuat ulang
container yang kuncinya berubah.

**Panggilan antar-service dijawab 401 "Invalid internal service key"** — tiap service hanya punya kunci untuk
service yang boleh ia panggil (`infra/service-calls.json`), dan tanda tangannya berlaku 5 menit. Periksa berurutan:
apakah panggilan itu ada di daftar; apakah `.deploy/service-keys/<service>.env` ada dan lebih baru dari rotasi
terakhir; apakah kedua container dibuat ulang setelahnya (`$DC ps`). Log service yang dipanggil menyebut
pemanggilnya di `caller`. Jangan menempelkan isi berkas itu ke mana pun: isinya kunci.
Setelah `rollback.sh` ke rilis sebelum F-010, 401 yang sama muncul sampai semua container diganti: kode lama belum
mengenal tanda tangan. Itu selesai sendiri; kalau tidak, `$DC ps` menunjukkan container mana yang belum dibuat ulang.

Ping Discord `Hydromart scheduler: sweep <job> on <host> FAILED` berbeda: satu sweep gagal. `sweep.sh` sudah
mengulang permintaan yang ditolak cepat sampai 4× dalam semenit, jadi restart saat deploy tidak lagi
memicunya. Ping ini berarti service itu tidak menjawab selama semenit penuh, atau menjawab `"ok":false`
(satu putaran gagal semuanya). `$DC logs --tail 200 scheduler | grep <job>` menunjukkan yang mana.

## ExporterDown

`node-exporter`, `postgres-exporter`, atau `cadvisor` mati, atau gagal dibaca lebih dari 10% dalam 15 menit;
**alert yang bergantung padanya buta selama itu.** Lihat `docker stats` dulu: exporter yang mentok di `mem_limit`
menjawab terlalu lambat (batas Prometheus 10 detik). `$DC up -d <exporter>`. Perlakukan sebagai insiden kecil,
bukan noise: tanpa ini, `DiskSpaceLow` tidak akan menyala.

## Container `running` tapi UNHEALTHY (dari watchdog)

Watchdog hanya **melapor**, tidak me-restart, karena proses yang hang butuh orang yang membaca lognya
lebih dulu.

```bash
$DC ps --format '{{.Service}} {{.State}} {{.Health}}'
$DC logs --tail 120 <service>
docker inspect --format '{{json .State.Health}}' $($DC ps -q <service>) | tail -c 600
```

Sesudah membaca log: `$DC restart <service>` bila prosesnya memang hang. Untuk `web`: pelanggan melihat
layar kosong; untuk `caddy`: TLS ingress; keduanya dilihat juga oleh workflow Uptime.

Untuk `clamav` (pemindai dokumen HR dan SOP): yang berhenti hanya unggah dokumen, dengan pesan "Pemindai file sedang
tidak tersedia". Absensi, gaji, dan membuka dokumen lama tetap jalan. Lihat penyebabnya di `$DC logs --tail 120 clamav`:

- `clamd` mati atau belum selesai memuat (sampai satu menit setelah menyala): tunggu, atau `$DC restart clamav`;
- daftar virusnya lebih tua dari 7 hari, karena `freshclam` tidak bisa mengunduh: pemindaian tetap jalan dengan
  daftar lama. `$DC restart clamav` mencoba lagi; tertulis `429` atau `403`, tunggu satu hari dulu.

Jangan mengosongkan `CLAMD_HOST` supaya unggahan bisa lewat: file yang tidak diperiksa akan dibuka di komputer HR.

## Backup atau drill restore gagal / basi

Pesan datang dari `backup-db.sh`, `restore-db.sh --drill`, `check-backup-freshness.sh`, atau
`backup-offsite.sh`.

```bash
bash scripts/check-backup-freshness.sh       # umur dump, drill, salinan luar kotak
crontab -l | grep -A2 'hydromart (scripts/install-host-cron.sh)'   # kosong = blok cron tak terpasang: kotak tanpa jaring
tail -50 /var/log/hydromart-backup.log
```

Blok cron hilang (kotak baru/dibangun ulang) → `bash scripts/install-host-cron.sh`. Salinan luar kotak gagal →
cek `BACKUP_OFFSITE_DEST` dan kunci `BACKUP_S3_*` di `.env`, dan sertifikat publik yang dipakai mengenkripsi
(`BACKUP_ENV_CERT`, bawaan `ops/env-backup-public.pem`): tanpa itu tak ada yang dikirim (D8). Sampai satu drill
lulus lagi, perlakukan backup sebagai tidak bisa dipercaya dan jalankan `bash scripts/backup-db.sh` dengan tangan.

## Deploy gagal / commit tidak terkirim

`deploy.yml` merah. Baca log run-nya; penyebab yang pernah terjadi: CI di `main` merah atau dibatalkan
(commit **tidak** dideploy dan itu memang benar), image belum terbit (`Images` workflow), migrasi gagal (kode
dikembalikan, stack yang jalan tidak disentuh), cek kesehatan gagal (rollback otomatis). Stack yang jalan
tidak pernah dibiarkan setengah-baru tanpa dikembalikan; lihat pesan `[deploy]` terakhir dan
`cat .deploy/last-good-sha`.

## OtpSmsVolumeHigh

Lebih dari 60 SMS kode OTP keluar dalam satu jam (dihitung dari respons 2xx di lima rute yang mengirim kode:
`register`, `login`, `otp/resend`, `me/phone`, `totp/enrolment`). Tiap SMS ditagih Zenziva, dan hari biasa hanya
satu digit sampai belasan **per hari** untuk seluruh platform.

```bash
bash scripts/check-zenziva-balance.sh                    # saldo yang sedang terkuras
$DC logs --since 1h auth | grep "OTP daily cap reached"  # nomor yang sudah kena batas 10 per 24 jam
```

Dua batas sudah ada, dan alert ini menyala justru ketika keduanya diam: per **alamat** (`RATE_LIMIT_OTP_MAX` per
`RATE_LIMIT_OTP_WINDOW_SECONDS`, 20 per jam) dan per **nomor** (`OTP_DAILY_MAX_PER_NUMBER`, 30 per 24 jam, dan paling
banyak 10 di antaranya dari satu alamat: `OTP_DAILY_MAX_PER_NUMBER_IP`; setelah 30 habis, alamat yang pernah dipakai
nomor itu masuk dalam 30 hari terakhir tetap dilayani, dalam jatah 10 itu). Lonjakan
yang melewati keduanya berarti banyak alamat **dan** banyak nomor — atau kampanye yang sah (cek dulu dengan pemilik: promo,
pendaftaran massal). Kalau penyalahgunaan: turunkan `RATE_LIMIT_OTP_MAX` di `.env`, lalu `$DC up -d gateway`
(`up -d`, bukan `restart`: env berubah). Kalau sah, tidak ada yang perlu diubah selain menjaga saldo.

## OtpFailuresHigh / AccessRefusedHigh / PersonalDataReadsHigh

Layanannya sehat, tapi ada yang memakainya dengan cara yang tidak biasa. Ketiganya peringatan, bukan gangguan:
tidak ada yang rusak, dan pelanggan tidak merasakan apa pun. Batasnya diambil dari 14 hari pemakaian nyata
(28 Des 2026) dan tertulis di samping aturannya di `ops/alert-rules.yml`.

| Alert                   | Artinya                                                               | Tertinggi yang pernah normal |
| ----------------------- | --------------------------------------------------------------------- | ---------------------------- |
| `OtpFailuresHigh`       | > 30 kode OTP ditolak dalam 15 menit: kode ditebak di banyak nomor    | di bawah 5                   |
| `AccessRefusedHigh`     | > 300 jawaban 401/403/429 dari satu layanan dalam 15 menit            | 93 (gateway)                 |
| `PersonalDataReadsHigh` | > 300 pembacaan data pelanggan, agen, atau karyawan dalam satu jam    | sekitar 10                   |

```bash
# Alamat mana yang paling sering ditolak, 30 menit terakhir. Ganti `auth` dengan layanan di alertnya;
# untuk gateway-service lihat layanan di belakangnya, karena yang mencatat permintaan adalah layanan itu.
$DC logs --since 30m --no-log-prefix auth | grep -E '"statusCode":(400|401|403|429)' |
  grep -oE '"x-forwarded-for":"[^"]+"' | sort | uniq -c | sort -rn | head
# Siapa yang masuk dan apa yang ia buka: layar Audit di /hq/audit, saring per orang dan jam
```

1. **Baru saja deploy?** `AccessRefusedHigh` tepat sesudah deploy hampir selalu izin yang rusak, bukan serangan.
   Buka satu layar yang dilaporkan, lihat rute mana yang 403, dan kembalikan rilisnya bila perlu.
2. **Satu alamat mendominasi?** Batas per alamat di gateway sudah menahannya (429). Kalau terus berjalan, blokir
   alamatnya di firewall VPS.
3. **`PersonalDataReadsHigh`:** cari akunnya di layar Audit. Kalau pemiliknya tidak mengenali pekerjaan itu, cabut
   sesinya dari halaman staf (nonaktifkan akunnya), lalu mulai [RUNBOOK_DATA_BREACH.md](RUNBOOK_DATA_BREACH.md): UU PDP memberi waktu
   3 x 24 jam sejak kebocoran diketahui.
4. **Pekerjaan yang sah** (impor besar, depot baru, rekap tahunan): tidak ada yang perlu diubah. Kalau sering
   terjadi, naikkan batasnya di `ops/alert-rules.yml` dan tulis angka barunya di komentar aturan itu.

## OTP tak sampai (tak ada yang bisa daftar/masuk)

`$DC logs --tail 100 auth | grep -i zenziva`. Penyebab yang paling sering bukan kode: **saldo Zenziva habis**
atau kredensial berubah. Belum ada pemantauan saldonya — cek di konsol Zenziva. `OTP_DELIVERY_CHANNEL` tidak
boleh `console` di produksi (service menolak boot).

## Sertifikat TLS

`scripts/check-tls-expiry.sh` (Senin) memperingatkan di bawah 21 hari. Caddy memperbarui sendiri; kalau
berhenti diam-diam: `$DC logs --tail 100 caddy | grep -i -E "obtain|renew|error"`, pastikan port 80/443
terbuka dan DNS `A` menunjuk ke kotak ini.
