# Saat situs dibanjiri kunjungan palsu

Banjir di tingkat jaringan sudah ditahan BiznetGio (Proteksi Anti DDoS, lewat Cloudflare Magic Transit). Dokumen
ini untuk banjir yang lolos dari sana: ribuan kunjungan yang tampak seperti orang biasa. Penyaringnya Cloudflare.
Sehari-hari penyaring itu **mati**, dan menyalakannya butuh sekitar 10 menit.

Yang dibutuhkan: akun Cloudflare pemilik (zona `hydromart-digital.com` dan `depothydromart.id`), dan izin
menjalankan workflow **Deploy** di GitHub.

## Kapan dinyalakan

Nyalakan kalau **ketiganya** benar:

1. Alarm Uptime atau `ServiceDegraded` menyala, atau kasir melaporkan aplikasi macet.
2. Tidak ada deploy dalam satu jam terakhir (kalau ada, mulai dari [RUNBOOK_INCIDENTS.md](RUNBOOK_INCIDENTS.md)).
3. Permintaan melonjak jauh di atas biasanya, padahal pesanan tidak ikut naik.

## Menyalakan

Urutannya penting. Kalau awan dinyalakan lebih dulu, semua pelanggan terhitung sebagai beberapa alamat saja dan
saling memblokir.

1. GitHub, **Actions, Deploy, Run workflow**, mode `origin-lock`. Tunggu baris `ready: turn every cloud orange now`.
2. Cloudflare, **DNS**, di kedua zona: ubah awan menjadi oranye untuk ketujuh nama ini:
   - `hydromart-digital.com`, `www`, `api`, `ai`, `staging-ai`
   - `depothydromart.id`, `www`

   Kunjungan mulai tersaring begitu awannya oranye.
3. Workflow meneruskan sendiri: menunggu semua nama lewat Cloudflare, menunggu 5 menit sampai jawaban DNS lama
   habis, lalu menutup port 80 dan 443 untuk siapa pun selain Cloudflare. Selesai kalau tertulis `LOCKED`.
4. Masih lambat? Di zona `hydromart-digital.com` nyalakan aturan **Under Attack web** (lihat Persiapan). Jangan
   nyalakan tombol "Under Attack Mode" untuk seluruh zona: aplikasi ponsel, WhatsApp, dan n8n tidak bisa menjawab
   tantangannya.

Kalau workflow berhenti dengan `not locked`, baris itu menyebut nama yang awannya belum oranye. Betulkan, lalu
jalankan `origin-lock` lagi. Sementara itu pengunjung tetap dilayani.

## Mematikan

1. Matikan aturan **Under Attack web**.
2. Workflow **Deploy**, mode `origin-unlock`. Tunggu `OPEN`.
3. Cloudflare, **DNS**: ubah ketujuh awan menjadi abu-abu.

Server berhenti mempercayai Cloudflare dengan sendirinya 5 sampai 10 menit kemudian. Pastikan dengan mode
`origin-status`: harus tertulis `state: off · trust: off · firewall: open`.

Kalau awan terlanjur abu-abu saat server masih terkunci, situs tidak bisa dibuka paling lama 5 menit: cron di server
melihatnya, membuka kunci, dan mengirim alarm.

## Selama menyala

- Semua data pelanggan lewat server Cloudflare. Kebijakan privasi menyebutnya. Matikan begitu serangan reda.
- Permintaan yang lebih lama dari sekitar 2 menit dijawab error 524. Penghapusan data besar di `/hq/retention` bisa
  terkena; pekerjaannya di server tetap selesai.
- Deploy, sertifikat, dan pencadangan berjalan seperti biasa.
- Server menyala ulang: kunci terpasang lagi paling lama 5 menit kemudian.

## Persiapan (sekali, sebelum dibutuhkan)

Pengaturan ini tidak berpengaruh selama awannya abu-abu. Berlaku untuk kedua zona, kecuali disebut lain.

| Tempat | Isi | Kenapa |
| --- | --- | --- |
| SSL/TLS, Overview | **Full (strict)** | Cloudflare memeriksa sertifikat server kita |
| Security, Bots | Bot Fight Mode **mati** | menolak aplikasi ponsel, WhatsApp, dan n8n, dan tidak bisa dikecualikan |
| Speed, Optimization | Rocket Loader **mati** | aturan halaman (CSP) kita menolak script sisipan |
| Security, Settings | Email Address Obfuscation **mati** | sama |
| Web Analytics | sisipan otomatis **mati** | sama |
| Network | Pseudo IPv4: **Overwrite Headers** | satu jaringan IPv6 bisa memakai alamat tak terbatas; dengan ini tetap dihitung satu |
| Caching, Cache Rules | `api`, `ai`, `staging-ai`: **Bypass cache** | jawaban berisi data orang |
| Rules, Configuration Rules | `api`, `ai`, `staging-ai`: Browser Integrity Check **mati** | menolak pemanggil yang bukan peramban |
| Rules, Configuration Rules | **Under Attack web**: `hydromart-digital.com`, Security Level *I'm Under Attack*, dibuat lalu **dimatikan** | dinyalakan pada langkah 4 |
| Akun, Authentication | verifikasi dua langkah **menyala** | siapa pun yang masuk ke akun ini bisa memindahkan situs |

Di GitHub, rahasia `VPS_HOST` harus berisi alamat IP. Mode `origin-status` memeriksanya.

## Latihan

Sekali setelah dipasang, lalu setiap 6 bulan, setelah pukul 21.00 WIB. Nyalakan, periksa, matikan, lalu catat di
tabel.

Yang diperiksa: web, aplikasi pelanggan, aplikasi Ops, kasir, absen, pesan WhatsApp masuk, web AI, satu deploy, dan
alamat IP di log aktivitas (harus alamat pemeriksa, bukan alamat Cloudflare).

| Tanggal | Menyala dalam | Mati dalam | Telkomsel | IndiHome | Biznet | Catatan |
| --- | --- | --- | --- | --- | --- | --- |
| | | | | | | |

## Yang bekerja di belakangnya

- `scripts/origin-lock.sh`: kepercayaan kepada Cloudflare dan kunci port. Alasannya tertulis di sana.
- `infra/caddy/cloudflare-ips.caddy`: daftar alamat Cloudflare, dibandingkan dengan aslinya setiap Senin.
- `scripts/check-visitor-ip.sh`: tes bahwa layanan menerima alamat asli pengunjung, saat saklar mati dan menyala.
