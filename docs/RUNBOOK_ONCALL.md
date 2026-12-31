# Siapa yang dibangunkan, dan oleh apa (N12)

Sebelum dokumen ini: alert menyala ke satu webhook tanpa nama orang di belakangnya,
tautannya kosong, ada 12 alert infrastruktur dan **nol** alert bisnis, dan satu-satunya
runbook di repo cakupannya satu deploy HR. Tidak ada rotasi, tidak ada eskalasi, tidak ada
halaman status pelanggan.

Yang berubah di kode ada di bawah. Yang **tidak bisa** diselesaikan dari repo — nama orang,
nomor telepon, dan siapa yang menjawab pukul dua pagi — ditandai **PEMILIK: Anda**.

---

## 1. Apa yang sekarang bisa membangunkan orang

| Alert                                | Kelas                    | Arti                                                                                   |
| ------------------------------------ | ------------------------ | -------------------------------------------------------------------------------------- |
| `ServiceDown`, `ServiceCrashLooping` | infra · critical         | prosesnya mati atau berputar-putar                                                     |
| `HighErrorRate`, `HighLatencyP95`    | infra · critical/warning | prosesnya hidup tapi menjawab salah atau lambat                                        |
| `ExporterDown`, host & datastore     | infra                    | yang mengukur ikut mati, disk, memori, Postgres/Redis                                  |
| **`NoOrdersCreated`**                | **bisnis · critical**    | lima jam tanpa satu pun pesanan (aplikasi/kasir/WhatsApp), diperiksa 12:00–20:00 WIB   |
| **`CheckoutFailing`**                | **bisnis · critical**    | >5% percobaan checkout menjawab 5xx                                                    |
| **`PaymentConfirmFailing`**          | **bisnis · critical**    | kaki uang gagal — penjualan tercatat, pembayaran tidak                                 |
| **`SchedulerSweepsSilent`**          | **bisnis · warning**     | scheduler hidup tapi tidak menyapu apa pun                                             |

Empat yang terakhir baru. Semuanya tidak butuh instrumentasi baru — dibangun di atas
histogram HTTP yang sudah ada. Itu juga membatasi apa yang bisa dikatakannya: mereka
berkata "pesanan berhenti dibuat", bukan "pesanan salah".

**Selector-nya harus rute yang benar-benar ada.** Versi pertama dua alert bisnis memilih rute
`.*/orders` dengan method POST; tak ada rute itu (pesanan dibuat di `/orders/checkout` dan
`/orders/walk-in`), jadi `NoOrdersCreated` menyala setiap hari kerja apa pun yang dipesan dan
`CheckoutFailing` tak pernah bisa menyala — dan tes promtool lulus karena fixture-nya menulis label
karangan yang sama. `scripts/check-alert-routes.mjs` (CI) kini mencocokkan setiap selector dan setiap
label fixture dengan rute yang dideklarasikan controller. Apa yang benar-benar dievaluasi Prometheus
di kotak tampak di bagian PROMETHEUS pada `Registry pull check` mode `diagnose`.

Apa yang harus dilakukan saat tiap alert menyala: [RUNBOOK_INCIDENTS.md](RUNBOOK_INCIDENTS.md).

**Yang masih tidak bisa dijawab siapa pun dari luar:** apakah angka-angkanya BENAR. Selisih
kas, harga yang salah, poin yang tidak masuk — tidak ada alert untuk itu dan tidak akan ada
sampai service memancarkan metrik bisnisnya sendiri. Ditulis di sini supaya diamnya tidak
terbaca sebagai sehat.

## 2. Tautan di dalam notifikasi

Alertmanager membangun tautan notifikasi dari `--web.external-url`. Tanpa itu ia memakai
hostname kontainer (`http://<container-id>:9093/...`) — URL yang ditolak Discord dengan 400
dan tidak bisa dibuka siapa pun. Itulah sebabnya `title_link` sengaja dikosongkan dulu.

Sekarang: setel `ALERTMANAGER_EXTERNAL_URL` di `.env`. Kalau Anda hanya membukanya lewat
terowongan SSH, `http://localhost:9093` adalah jawaban yang sah — dan itu default-nya.

## 3. Rotasi dan eskalasi — **PEMILIK: Anda**

Isi tabel ini dan commit. Tidak ada nilai default yang jujur di sini: rotasi yang ditebak
repo adalah rotasi yang tidak ada orangnya.

Tabel di antara dua penanda di bawah dibaca mesin. `node scripts/check-oncall-rota.mjs`
menolak: setiap sel yang masih placeholder, nama yang tidak berbentuk nama, kontak yang bukan
nomor/email yang bisa dihubungi, nomor yang jelas-jelas tebakan (`081234567890`), primer dan
sekunder yang ternyata orang yang sama, janji jawab yang lebih lama dari eskalasinya — dan
hilangnya penanda itu sendiri. Jadi selama tabel ini kosong CI **merah**, bukan diam; dan
menghapus barisnya tidak membuatnya hijau, karena tiga peran di bawah wajib ada.

<!-- ROTA:BEGIN — dibaca scripts/check-oncall-rota.mjs; jangan hapus penanda ini -->

| Peran                   | Nama                        | Kontak (WhatsApp/telepon atau email) | Jam                       | Janji waktu jawab |
| ----------------------- | --------------------------- | ------------------------------------ | ------------------------- | ----------------- |
| Primer                  | Pemilik Hydromart           | Catatan privat pemilik               | 24/7                      | 15 menit          |
| Sekunder                | TIDAK ADA — risiko diterima | —                                    | —                         | —                 |
| Bisnis (depot/keuangan) | Pemilik Hydromart           | Catatan privat pemilik               | jam kerja 09:00-20:00 WIB | 2 jam             |

<!-- ROTA:END -->

**Tidak ada sekunder, dan itu keputusan, bukan kolom yang belum diisi.** Hydromart
dijalankan satu orang hari ini. Menuliskan nama kedua yang tidak ada — atau alamat email
yang sama dengan primer — akan membuat gerbang di §8 hijau dan tidak mengubah apa pun pada
pukul dua pagi, jadi yang tertulis adalah keadaan sebenarnya.

Yang TIDAK tercakup, supaya tidak perlu ditemukan saat kejadian:

- Janji 15 menit di baris Primer hanya berlaku selama primer bangun dan memegang telepon.
  Tidak ada apa pun yang menjaganya. Kalau ia tidur, tidak ada yang terjadi.
- Tidak ada eskalasi otomatis, tidak ada acknowledge, tidak ada panggilan telepon.
  Satu-satunya hal yang terjadi pada alert yang tidak dijawab adalah `repeat_interval: 4h`
  memposting ulang pesan yang sama. Empat jam, bukan lima belas menit.
- Karena itu, `NoOrdersCreated` yang menyala pukul satu pagi realistisnya baru dilihat saat
  primer bangun. Untuk alert bisnis — kaki uang — itulah jendela kerugian yang sebenarnya.

Menutupnya butuh orang kedua yang punya kunci SSH-nya sendiri, keanggotaan grup `docker`,
dan akses baca `.env` di host — yaitu seluruh rahasia platform (lihat §7). Itu keputusan
kepercayaan, bukan keputusan teknis, dan tidak ada yang bisa mengambilnya selain pemilik.

**Nama dan kontaknya tidak di sini, karena repo ini publik** (audit F-017). Yang tertulis adalah peran
dan `Catatan privat pemilik`; nama, email, dan nomornya disimpan pemilik di luar repo.

Selain rujukan itu, kontak yang diterima hanya dua bentuk, karena hanya dua bentuk yang bisa membangunkan
orang: nomor Indonesia (`+62…`, `08…`) atau email. Nama grup chat bukan kontak on-call — grup itu
sudah menerima alert-nya, dan itulah masalah yang dokumen ini ada untuk menutup.

**Keputusan 2026-09-25: tambah kanal kedua, dan tuliskan eskalasinya.** Yang jujur saat ini:

- **Kanal kedua: alert `critical` masuk ke dua webhook** (`ops/alertmanager.yml`: receiver
  `ops-webhook-secondary`, `continue: true`; `warning` hanya ke yang utama). URL-nya adalah secret repo
  `ALERT_WEBHOOK_URL_2`; **Actions → Deploy → `alert-channel-2`** menulisnya ke
  `ops/alertmanager-secondary/webhook-url` di kotak dan mengirim satu baris uji. Tanpa berkas itu
  Alertmanager tetap boot sehat dan hanya receiver kedua yang gagal — diuji dengan image sungguhan
  (`scripts/check-alertmanager-config.sh`). Untuk mengganti kanalnya: perbarui secret lalu jalankan
  mode itu lagi. Di luar kotak, workflow **Uptime** (email GitHub + webhook `ALERT_WEBHOOK_URL` di
  repo) tetap jaring yang hidup bila kotaknya sendiri mati. Webhook kedua harus berada di **kanal
  lain**: skripnya menolak webhook yang masuk ke kanal pertama, karena setiap `critical` lalu datang
  dua kali di tempat yang sama.
- **Bukan orang kedua.** Dua kanal berarti dua tempat pesan mendarat; kalau keduanya dibaca orang yang
  sama, pukul dua pagi tak berubah. Kanal kedua paling berguna bila diikuti orang lain atau perangkat
  lain yang berbunyi.
- **Eskalasi tertulis:** karena Sekunder memang tidak ada, "bila primer diam 30 menit" tidak punya
  penerima. Yang tertulis sebagai gantinya: alert `critical` yang belum ditangani diposting ulang
  tiap 4 jam; Uptime merah mengirim email tersendiri; dan pemilik bisnis (baris ketiga tabel di atas)
  adalah orang yang sama. **Menambah orang kedua** mengubah semua ini dan adalah satu-satunya
  perbaikan nyata — di luar kemampuan kode.

Aturan eskalasi yang disarankan, sampai Anda menggantinya:

1. `critical` → primer, langsung. Tidak dijawab dalam 15 menit → sekunder.
2. `warning` → tidak membangunkan siapa pun; dibaca pada jam kerja berikutnya.
3. Alert bisnis (`NoOrdersCreated`, `PaymentConfirmFailing`) → primer **dan** pemilik
   bisnis: keduanya kehilangan uang, dan yang kedua tahu apakah depot memang tutup.

Tidak satu pun dari tiga aturan itu ditegakkan oleh perangkat. `ops/alertmanager.yml` punya
**dua** `receiver` dan satu `routes`: `critical` mendarat di kedua kanal, `warning` hanya di yang
utama — tetapi keduanya sama kerasnya di layar, dan tidak ada acknowledge, tidak ada panggilan
telepon, tidak ada eskalasi otomatis. Yang benar-benar terjadi pada alert yang tidak dijawab: ia
diposting ulang setiap `repeat_interval: 4h`. Empat jam, bukan lima belas menit — angka 15
menit di atas adalah janji manusia, dan §6 menghitung apa yang mesin benar-benar berikan.

## 4. Halaman status pelanggan, dan pemantau dari luar

**Halaman status pelanggan: tidak ada, dan sengaja belum dibuat.** Halaman status yang di-host di
infrastruktur yang sama dengan yang sedang mati adalah halaman status yang ikut mati. Membuatnya benar
berarti host di luar VPS ini — keputusan biaya, bukan keputusan kode. **PEMILIK: Anda.**

**Pemantau dari luar kotak: ada.** Semua alarm di atas (Prometheus, Alertmanager, watchdog, cek cron)
hidup di VPS yang sama dengan yang mereka awasi, jadi VPS, jaringan, atau penyedia yang mati tidak
melapor sama sekali. `.github/workflows/uptime.yml` bertanya ke produksi dari GitHub Actions tiap 10 menit
(`/health`, jalur gateway ke depot-service ke database, dan halaman web; tiga percobaan sebelum dihitung;
logikanya di `scripts/uptime-probe.sh`). Run yang merah membuat GitHub mengirim email ke pemilik repo tanpa
setup apa pun; secret `ALERT_WEBHOOK_URL` (opsional) ikut memposting ke Discord. Ini alarm asap, bukan
stopwatch: GitHub menjalankan jadwal terlambat saat sibuk dan tak pernah lebih cepat dari 5 menit.

**Watchdog juga melaporkan container yang `running` tapi gagal healthcheck** (`web` tidak di-scrape
Prometheus, Caddy kini punya healthcheck): satu pesan setelah dua run berturut-turut, satu saat pulih. Ia
**tidak** me-restart yang sakit — proses yang hang butuh orang yang membaca lognya lebih dulu.

Sementara itu, jalur yang sudah ada dan berfungsi: WhatsApp depot di `/help` (K1.5 menambah
jalur komplain yang tidak bergantung pada nomor depot terisi).

## 5. Dua pemeriksaan mingguan yang sekarang berjalan sendiri

| Skrip                            | Kapan       | Apa yang ditangkapnya                                                                                                                                                                                      |
| -------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/check-tls-expiry.sh`    | Senin 05:15 | sertifikat < 21 hari. Perpanjangan otomatis, dan itu justru sebabnya tidak ada yang menontonnya — kegagalannya bukan galat perpanjangan yang berisik, melainkan perpanjangan yang diam-diam berhenti (N13) |
| `scripts/check-log-retention.sh` | Senin 05:45 | `ops/docker-daemon.json` tidak pernah disalin ke host, atau Docker tidak pernah di-restart sesudahnya. Default Docker tak terbatas, dan itu mengisi disk (N14)                                             |

Keduanya dipasang oleh `scripts/install-host-cron.sh` dan melapor ke webhook yang sama.
Keduanya juga bisa dijalankan tangan kapan saja.

**Pengiriman log ke luar kotak: tidak ada.** Forensik pasca-insiden terbatas pada 50 MB × 3
per kontainer, dan kalau kotaknya hilang, lognya ikut hilang — sama seperti backup sebelum
disalin keluar (L2.7). Ini keputusan biaya yang belum diambil, bukan cacat yang terlewat.

---

## 6. Berapa lama sebelum ada yang tahu — angka dari `ops/`, bukan aspirasi

Keterlambatan sebelum notifikasi pertama = `for:` pada rule + satu `scrape_interval` (15s,
`ops/prometheus.yml`) + `group_wait: 30s` (`ops/alertmanager.yml`). Jadi janji waktu jawab di
§3 dihitung **sejak pesan masuk**, bukan sejak kerusakan mulai; yang di bawah ini adalah
selisih yang tidak bisa dijanjikan siapa pun karena sudah dibakar di konfigurasi.

| Alert                                                            | Kelas    | `for:`              | Notifikasi pertama paling lambat | Yang diharapkan dari primer                              |
| ---------------------------------------------------------------- | -------- | ------------------- | -------------------------------- | -------------------------------------------------------- |
| `ServiceCrashLooping`, `ContainerOOMKilled`, `PostgresDeadlocks` | critical | 0m                  | ~45s                             | jawab dalam janji §3                                     |
| `ServiceDown`, `PostgresDown`                                    | critical | 2m                  | ~2m45s                           | jawab dalam janji §3                                     |
| `HighErrorRate`, `CheckoutFailing`, `PaymentConfirmFailing`      | critical | 5m                  | ~5m45s                           | jawab dalam janji §3                                     |
| `DiskSpaceLow`                                                   | critical | 10m                 | ~10m45s                          | `scripts/docker-gc.sh` sebelum rebuild berikutnya        |
| `NoOrdersCreated`                                                | critical | 10m (jendela 5 jam) | ~5j 11m                          | konfirmasi ke bisnis: depot tutup, atau app tidak sampai |
| `HighLatencyP95`, `HostMemoryLow`                                | warning  | 10m                 | ~10m45s                          | dibaca jam kerja berikutnya                              |
| `EventLoopLagHigh`, `PostgresConnectionsNearMax`                 | warning  | 5m                  | ~5m45s                           | dibaca jam kerja berikutnya                              |
| `ExporterDown`                                                   | warning  | 5m (rata-rata 15m)  | ~7m15s                           | dibaca jam kerja berikutnya                              |
| `SchedulerSweepsSilent`                                          | warning  | 30m                 | ~30m45s                          | dibaca jam kerja berikutnya                              |

Tiga hal yang tabel ini membuat jujur, dan ketiganya adalah keputusan yang sudah diambil di
konfigurasi, bukan cacat:

1. **`NoOrdersCreated` bukan alert dua menit.** Jendelanya lima jam (pilihan pemilik, 28 Desember 2026), jadi pesanan
   bisa berhenti lima jam sebelum ada yang dibangunkan. Dengan sekitar 25 pesanan sehari, jendela
   dua jam menyala palsu 13 kali dalam 22 hari normal di bulan Desember; lima jam, 3 kali.
   Checkout yang menjawab 5xx tetap ditangkap `CheckoutFailing` dalam lima menit. Guard-nya
   mulai 12:00 WIB (05:00 UTC), bukan saat buka: lookback lima jam harus seluruhnya di dalam jam
   buka, atau alert menyala pada setiap pagi yang pesanan pertamanya datang belakangan. Pemeriksaan
   berhenti 20:00 WIB, jadi pesanan yang berhenti **setelah sekitar 14:50 WIB** baru menyalakan alert
   sekitar 12:10 WIB esok harinya.
2. **`warning` bisa hilang sama sekali.** `inhibit_rules` membungkam `warning` selama ada
   `critical` dengan label `service` yang sama. Itu sengaja (satu halaman per insiden), tapi
   artinya "tidak ada warning" bukan bukti tidak ada masalah lambat.
3. **Alert yang pulih memberi tahu.** `send_resolved: true`, jadi tidak perlu menunggu
   diam untuk menyimpulkan sudah beres — kalau pesan RESOLVED tidak datang, belum beres.

## 6b. MTTR mobile — kenapa build buruk tidak bisa dihentikan seketika (N8)

Bagian di atas menghitung berapa lama sampai ada yang **tahu**. Ini menghitung berapa lama
sampai sesuatu bisa **dihentikan**, dan untuk mobile jawabannya berbeda dari yang orang duga.

Ada dua tuas, dan tak satu pun menjangkau aplikasi yang sedang berjalan di tangan orang:

| Tuas                                                                                   | Apa yang dihentikannya                  | Kapan menggigit                                            |
| -------------------------------------------------------------------------------------- | --------------------------------------- | ---------------------------------------------------------- |
| `MOBILE_MIN_VERSION_CODE` (+ `_BY_ID` untuk membidik satu binary) lalu `up -d gateway` | pemakaian build yang sudah terpasang    | **peluncuran dingin berikutnya** pengguna itu              |
| `rollout_status: halted` lewat `workflow_dispatch` di `mobile.yml`                     | pemasangan dan pembaruan BARU dari Play | segera, tapi tidak menyentuh satu pun yang sudah terpasang |

Angka gate versi bukan tebakan, melainkan dibaca dari kodenya: `/mobile-config` dibaca
**sekali per peluncuran, oleh shell, sebelum apa pun terjadi**
(`services/gateway-service/src/gateway.setup.ts`). Jadi:

- Keputusan manusia + suntingan `.env` + `up -d gateway` — hitungan menit, dan ini bagian
  paling lambat.
- Gateway naik lagi — hitungan detik.
- Pengguna yang aplikasinya masih terbuka — **tidak terbatas.** Ia terus memakai build buruk
  itu sampai ia menutup dan membuka lagi. Tidak ada push, tidak ada pemutusan paksa.

Konsekuensinya satu, dan itu yang membuat N8 penting: **karena tidak ada yang bisa menarik
kembali build yang sudah berjalan, satu-satunya kendali nyata adalah membatasi berapa banyak
orang yang menerimanya sejak awal.** Itulah gunanya `rollout_status: inProgress` +
`user_fraction` di `mobile.yml` — rilis bertahap bukan kemewahan proses di sini, melainkan
pengganti tombol henti yang memang tidak bisa ada.

Rilis ke `production` tanpa fraksi berarti menerima bahwa kesalahan apa pun di dalamnya akan
berjalan di setiap telepon sampai tiap pemiliknya kebetulan membuka ulang aplikasinya.

## 7. Sebelum shift pertama: akses yang harus sudah ada

Tanpa semua ini, orang yang dibangunkan hanya bisa membaca alert dan tidak bisa
menindaknya. Daftarnya konkret dari repo, bukan generik:

| Yang dibutuhkan                                                                                                              | Di mana                                                                                                         | Kalau tidak ada                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SSH ke satu VPS itu (kunci **miliknya sendiri**, bukan `VPS_SSH_KEY` milik CI)                                               | host yang sama dengan `secrets.VPS_HOST`, repo di `secrets.VPS_REPO_PATH`                                       | tidak ada satu pun tindakan di bawah ini mungkin                                                                                                                |
| Keanggotaan grup `docker` di host                                                                                            | `docker compose` di `docker-compose.prod.yml`                                                                   | tidak bisa melihat log, tidak bisa restart apa pun                                                                                                              |
| Terowongan SSH untuk dasbor                                                                                                  | semuanya terikat loopback: Grafana `127.0.0.1:3300`, Prometheus `127.0.0.1:9090`, Alertmanager `127.0.0.1:9093` | tidak ada dasbor yang bisa dibuka dari internet — tidak ada halaman login untuk dicari                                                                          |
| Password Grafana                                                                                                             | `GRAFANA_ADMIN_PASSWORD` di `.env` host; `GF_USERS_ALLOW_SIGN_UP: "false"`                                      | tidak ada akun yang bisa dibuat sendiri; harus dibuatkan                                                                                                        |
| Akses ke chat yang menerima alert                                                                                            | webhook di `ops/alertmanager.webhook-url` (tidak di-commit)                                                     | alert menyala untuk ruangan yang dia tidak ada di dalamnya                                                                                                      |
| Kemampuan baca `.env` di host                                                                                                | dibutuhkan hampir semua skrip ops                                                                               | **catat risikonya**: `.env` itu berisi seluruh rahasia platform — memberi akses on-call berarti memberi itu juga. Tidak ada pemisahan yang lebih halus hari ini |
| Wewenang menjalankan `scripts/deploy.sh`, `rollback.sh`, `rebuild-stale.sh`, `docker-gc.sh`, `backup-db.sh`, `restore-db.sh` | `scripts/` di host                                                                                              | bisa mendiagnosis, tidak bisa memulihkan                                                                                                                        |
| Hak dispatch workflow di GitHub                                                                                              | `.github/workflows/deploy.yml`                                                                                  | perbaikan hanya bisa dari host                                                                                                                                  |

**Dasbor Grafana: satu, diprovision dari repo.** Buka `http://127.0.0.1:3300` lewat terowongan SSH →
**Hydromart — ringkasan operasional** (`ops/grafana-dashboards/hydromart-overview.json`): baris pertama menjawab
"apakah uangnya mengalir" (pesanan, checkout 5xx, konfirmasi pembayaran, sapuan terjadwal), lalu per service, lalu
kotak dan basis data (disk, memori, koneksi Postgres, OOM-kill, deadlock). Dasbor itu tidak bisa disimpan dari layar
(`allowUiUpdates: false`) — ubah berkas JSON-nya di repo; CI memeriksa JSON, nama metrik, selector rute, dan
mem-parse setiap kueri dengan promtool. Sebelum ada dasbor ini, orang yang pertama membuka Grafana pukul dua pagi
menemukan layar kosong dan harus menulis PromQL dari nol.

Satu fakta yang mengubah rencana pemulihan, dan sudah diukur: **sejak 2026-09-17 VPS ini berjalan dalam
mode registry** (`IMAGE_PREFIX=ghcr.io/m0gsy/hydromart-digital-`). Image dibangun CI dan hanya ditarik di
kotak, jadi `scripts/rollback.sh` **menarik image commit sebelumnya** (`.deploy/prev-sha`) — deploy
terakhir yang diukur menarik 19 image dalam 59 detik, dan tidak ada yang dikompilasi di mesin yang sedang
sakit. Disk tetap penting (`DiskSpaceLow` masih `critical`: dump dan image menumpuk di sana). Rollback
hanya kode; migrasi yang harus dibatalkan butuh `scripts/restore-db.sh` dari backup pra-deploy. (Catatan
lama di dokumen ini mengatakan mode build-locally; itu benar sampai 17 September dan tidak lagi.)

## 8. Pemeriksa rota

```sh
node scripts/check-oncall-rota.mjs            # gate: exit 1 selama rota belum berisi orang
node scripts/check-oncall-rota.mjs --self-test # bukti gate-nya bisa merah dan bisa hijau
```

Ada karena pola kegagalan repo ini yang paling mahal bukan alert yang salah, melainkan
pemeriksaan yang hijau padahal subjeknya tidak ada. Karena itu `--self-test` ikut
membuktikan pemeriksa ini **gagal ketika seksi rota dihapus**, bukan hanya ketika isinya
salah.

**Terpasang di CI**: `ci.yml` (job `guards`) menjalankan `node scripts/check-oncall-rota.mjs`, jadi rota
yang kosong atau berisi tebakan membuat CI merah. (Bagian ini dulu mengatakan pemeriksa belum terpasang
dan memberi dua baris YAML untuk memasangnya; keduanya sudah dipasang.)
