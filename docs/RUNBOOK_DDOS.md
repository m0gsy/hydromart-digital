# Saat situs dibanjiri kunjungan palsu

Banjir di tingkat jaringan sudah ditahan BiznetGio (Proteksi Anti DDoS, lewat Cloudflare Magic Transit). Dokumen
ini untuk banjir yang lolos dari sana: ribuan kunjungan yang tampak seperti orang biasa. Penyaringnya Cloudflare.
Sehari-hari penyaring itu **mati**, dan menyalakannya butuh sekitar 10 menit.

Yang dibutuhkan: akun Cloudflare pemilik (zona `hydromart-digital.com` dan `depothydromart.id`), dan izin
menjalankan workflow **Deploy** di GitHub. Bagian [Persiapan](#persiapan-sekali-sebelum-dibutuhkan) harus sudah
selesai; tanpa itu jangan menyalakannya.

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

   Kunjungan mulai tersaring begitu awannya oranye. Batasnya 15 menit sejak baris `ready`.
3. Workflow meneruskan sendiri: menunggu semua nama lewat Cloudflare, menunggu 5 menit sampai jawaban DNS lama
   habis, lalu menutup port 80 dan 443 untuk siapa pun selain Cloudflare. Selesai kalau tertulis `LOCKED`.
4. Masih lambat? Di zona `hydromart-digital.com` nyalakan aturan **Under Attack web** (lihat Persiapan). Jangan
   nyalakan tombol "Under Attack Mode" untuk seluruh zona: aplikasi ponsel, WhatsApp, dan n8n tidak bisa menjawab
   tantangannya.

Kalau workflow berhenti dengan `not locked`, baris itu menyebut nama yang awannya belum oranye. Betulkan, lalu
jalankan `origin-lock` lagi. Sementara itu pengunjung tetap dilayani.

Berubah pikiran di tengah jalan? Jalankan `origin-unlock`, juga saat `origin-lock` masih menunggu. Membatalkan
workflow di GitHub saja tidak cukup: skripnya bisa terus berjalan di server. Kalau ada `origin-lock` kedua yang
masih antre di GitHub, batalkan dulu yang itu, supaya tidak mengunci lagi sesudahnya.

## Mematikan

1. Matikan aturan **Under Attack web**.
2. Workflow **Deploy**, mode `origin-unlock`. Tunggu `OPEN`.
3. Cloudflare, **DNS**: ubah ketujuh awan menjadi abu-abu.

Server berhenti mempercayai Cloudflare dengan sendirinya, paling lama 15 menit kemudian. Pastikan dengan mode
`origin-status`: harus tertulis `state: off · trust: off · firewall: open`.

Kalau awan terlanjur abu-abu saat server masih terkunci, situs tidak bisa dibuka paling lama sekitar 10 menit: cron
di server melihatnya, membuka kunci, dan mengirim alarm. Lebih cepat: jalankan `origin-unlock`.

GitHub sedang tidak bisa dipakai? Lewat ssh, di folder repo: `bash scripts/origin-lock.sh unlock` (atau `lock`,
`status`). Kalau skripnya tidak ada, misalnya setelah rollback ke rilis lama, buka firewall dengan tangan:

```bash
sudo iptables -D DOCKER-USER -i eth0 -p tcp -m multiport --dports 80,443 -j ORIGIN-LOCK
```

## Selama menyala

- Semua data pelanggan lewat server Cloudflare. Kebijakan privasi menyebutnya. Matikan begitu serangan reda.
- Aturan **Under Attack web** juga menahan pemeriksaan dari GitHub, jadi alarm Uptime untuk "customer web app" menyala
  terus. Itu bukan tanda situs mati; periksa dengan ponsel.
- Pengunjung dengan alamat IPv6 tercatat sebagai alamat `240.` ke atas di log aktivitas. Itu pengganti dari
  Cloudflare, bukan alamat aslinya.
- Setengah menyala lebih dari satu jam (sebagian awan oranye, atau sudah `OPEN` tetapi awannya belum abu-abu) memicu
  alarm: selama itu server bisa dituju langsung dan alamat pengunjung bisa dipalsukan.
- Permintaan yang lebih lama dari sekitar 2 menit dijawab error 524. Penghapusan data besar di `/hq/retention` bisa
  terkena; pekerjaannya di server tetap selesai.
- Deploy, sertifikat, dan pencadangan berjalan seperti biasa.
- Server menyala ulang: kunci terpasang lagi paling lama 5 menit kemudian.

## Persiapan (sekali, sebelum dibutuhkan)

Pengaturan ini tidak berpengaruh selama awannya abu-abu. Berlaku untuk kedua zona, kecuali disebut lain. Saat menyimpan
aturan, Cloudflare memperingatkan bahwa awannya masih abu-abu: pilih *Ignore and deploy rule anyway*, jangan *Create a new
proxied DNS record*, karena itu menyalakan awannya.

| Tempat | Isi | Kenapa |
| --- | --- | --- |
| SSL/TLS, Overview | **Full (strict)** | Cloudflare memeriksa sertifikat server kita |
| Security, Bots | Bot Fight Mode **mati** | menolak aplikasi ponsel, WhatsApp, dan n8n, dan tidak bisa dikecualikan |
| Speed, Optimization | Rocket Loader **mati** | aturan halaman (CSP) kita menolak script sisipan |
| Security, Settings | Email Address Obfuscation **mati** | sama |
| Speed, Real user monitoring | **Disable completely** (kalau belum dipilih, Cloudflare menyisipkan skripnya sendiri) | sama |
| Network | Pseudo IPv4: **Overwrite Headers** | satu jaringan IPv6 bisa memakai alamat tak terbatas; dengan ini tetap dihitung satu |
| Caching, Cache Rules | `api`, `ai`, `staging-ai`: **Bypass cache** | jawaban berisi data orang |
| Rules, Configuration Rules | `api`, `ai`, `staging-ai`: Browser Integrity Check **mati** | menolak pemanggil yang bukan peramban |
| Rules, Configuration Rules | **Under Attack web**: `hydromart-digital.com`, pengaturan *I'm Under Attack*, disimpan sebagai draf (**mati**) | dinyalakan pada langkah 4 |
| Akun, Authentication | verifikasi dua langkah **menyala** | siapa pun yang masuk ke akun ini bisa memindahkan situs |

Di GitHub, rahasia `VPS_HOST` harus berisi alamat IP. Mode `origin-status` memeriksanya.

## Latihan

Setelah pukul 21.00 WIB. Nyalakan, periksa, matikan, lalu catat di tabel.

1. Malam pertama: hanya `depothydromart.id` dan `www`-nya yang dibuat oranye, 30 menit. `origin-lock` berakhir dengan
   `not locked` setelah 15 menit, dan itu memang yang diharapkan: ia hanya mengunci kalau ketujuh nama oranye.
2. Malam kedua: ketujuh nama, 30 menit.
3. Setelah itu setiap 6 bulan, langkah 2 saja.

Yang diperiksa: web, aplikasi pelanggan, aplikasi Ops, kasir, absen, pesan WhatsApp masuk, web AI, satu deploy, satu klip di
`depothydromart.id/galeri` dari iPhone, dan alamat IP di log aktivitas (harus alamat pemeriksa, bukan alamat Cloudflare).

Router rumah atau kantor bisa memegang alamat lama sampai beberapa menit lebih lama dari 5 menit; pakai data seluler untuk
melihatnya lebih cepat.

| Tanggal | Menyala dalam | Mati dalam | Telkomsel | IndiHome | Biznet | Catatan |
| --- | --- | --- | --- | --- | --- | --- |
| | | | | | | |

## Yang bekerja di belakangnya

- `scripts/origin-lock.sh`: kepercayaan kepada Cloudflare dan kunci port. Alasannya tertulis di sana.
- `infra/caddy/cloudflare-ips.caddy`: daftar alamat Cloudflare, dibandingkan dengan aslinya setiap Senin.
- `scripts/check-visitor-ip.sh`: tes bahwa layanan menerima alamat asli pengunjung, saat saklar mati dan menyala.
