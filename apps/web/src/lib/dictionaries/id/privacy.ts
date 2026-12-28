// Kebijakan Privasi (UU 27/2022 tentang Pelindungan Data Pribadi). Halaman statis;
// sumber kebenaran Bahasa. `sections` di-render berurutan sebagai heading + paragraf.
// Perbarui `effective` setiap kali isi kebijakan berubah secara material — DAN naikkan
// `CONSENT_DOCUMENT_VERSION` di services/auth-service/.../consent.service.ts ke tanggal
// yang sama. Baris consent menyimpan versi itu, jadi kalau keduanya berbeda, ledger akan
// mengaku pelanggan menyetujui teks yang tidak pernah mereka lihat. Itu persis cacat yang
// terjadi sampai 29 Agustus 2026 (versi tertulis '1.0', dokumennya belum ada).
export const privacy = {
  effective: 'Berlaku sejak 29 Desember 2026',
  intro:
    'Hydromart menghormati privasimu. Aplikasi dan situs Hydromart dikelola oleh PT Indowater Air Minum, pemilik merek Hydromart, sebagai pengendali data pribadimu. Kebijakan ini menjelaskan data pribadi apa yang kami kumpulkan, untuk apa, berapa lama kami simpan, dan hak-hakmu berdasarkan UU No. 27 Tahun 2022 tentang Pelindungan Data Pribadi (UU PDP).',
  sections: [
    {
      heading: 'Info promo dan penawaran',
      body: 'Kalau kamu pernah memesan dari salah satu depot kami, sesekali kami mengirim kabar promo dari depot itu — sebagai baris di kotak notifikasi aplikasimu, dan sebagai notifikasi perangkat kalau kamu mengizinkannya. Dasar pemrosesannya adalah kepentingan sah kami untuk memberi tahu pelanggan sendiri tentang layanan yang sudah kamu pakai, bukan persetujuan pemasaran terpisah. Kamu bisa berhenti kapan saja lewat Akun › Preferensi › Info promo & penawaran, dan itu berlaku seketika tanpa memengaruhi pemberitahuan status pesananmu. Kami tidak menjual atau menyewakan datamu ke pihak ketiga untuk pemasaran mereka.',
    },
    {
      heading: 'Data yang kami kumpulkan',
      body: 'Saat kamu mendaftar dan memesan: nama, nomor telepon, email (opsional), dan alamat pengantaran. Saat pesanan diantar, kurir mengambil bukti pengantaran berupa foto penyerahan, tanda tangan penerima, nama penerima, serta titik lokasi (GPS) dan waktu penyerahan. Kalau kamu membuka situs kami lewat tautan atau kode QR yang membawa kode kampanye (misalnya dari pameran, poster depot, atau iklan), kode itu disimpan di perangkatmu lalu ikut tercatat saat kamu mendaftar atau mengajukan kemitraan waralaba. Kode itu hanya berisi nama kampanyenya; ia tidak mencatat halaman apa yang kamu buka.',
    },
    {
      heading: 'Lokasi perangkat',
      body: 'Kalau kamu menekan “Gunakan lokasi saya” di beranda, saat menyimpan alamat, atau saat memesan, aplikasi membaca lokasi perangkatmu — lokasi presisi (GPS) bila diizinkan, agar kurir menemukan titik antar — lalu mengirimkannya ke server kami untuk mencari depot terdekat dan memeriksa jangkauan antarnya. Titik itu tersimpan pada alamat dan pesananmu. Izin lokasi opsional: titik bisa kamu isi sendiri (koordinat atau link Google Maps). Lokasi hanya dibaca saat tombol ditekan, tidak di latar belakang, tidak dibagikan ke pihak ketiga, tidak untuk iklan maupun analitik, dikirim terenkripsi, dan bisa diminta hapus bersama data akunmu.',
    },
    {
      heading: 'WhatsApp',
      // 23 Desember 2026: nomor layanan pelanggan 0811-151-921 pindah ke WhatsApp Business Platform
      // (Cloud API). Keputusan pemilik: pengendali saluran ini PT Hydromart Kelola Profesional, bukan
      // PT Indowater; percakapan sepi 30 hari ditutup otomatis. Sumber setiap angka: web AI closeIdle
      // (30 hari tanpa pesan, serah ke CS, atau tindakan petugas), wa_purge_expired (isi 90 hari setelah
      // ditutup, nama profil, kontak 12 bulan kecuali yang pernah berhenti, wa_audit 24 bulan),
      // assist_purge_expired (usulan 24 jam / 7 hari, ringkasan bersama isi), menu 1 = HD-18 by-phone
      // (src/lib/wa/orders.ts); HD retention_policies (wa_messages 180 hari, wa_consents 3 tahun, nomor
      // yang terakhir STOP tidak dihapus) dan kode DAFTAR ikut bukti izinnya (crm purgeBefore). Promo lewat
      // WhatsApp belum menyala (WA_MARKETING_ENABLED kosong); kalimat untuk promo ditambahkan saat itu dinyalakan.
      body: 'Nomor WhatsApp layanan pelanggan Hydromart, 0811-151-921, dikelola oleh PT Hydromart Kelola Profesional, pengelola depot Hydromart, sebagai pengendali data untuk percakapan dan pemberitahuan lewat nomor itu (“kami” di bagian ini). Kalau kamu mengirim pesan ke nomor itu, kami menyimpan nomor WhatsApp-mu, nama profil WhatsApp-mu (yang kami terima dari WhatsApp), isi pesan dari dan ke kamu, serta waktu dan status pengirimannya, untuk menjawab permintaanmu. Balasan pertama datang dari menu otomatis yang tidak memakai AI. Pilihan 1 di menu itu menampilkan pesanan yang memakai nomor WhatsApp-mu (nomor pesanan, isi, total, status pembayaran dan pesanan, depot, dan waktu antar), yang kami ambil dari sistem pesanan Hydromart yang dikelola PT Indowater Air Minum. Kalau kamu memilih bicara dengan tim layanan pelanggan, petugas kami yang membaca dan membalas. Petugas bisa meminta AI menyiapkan usulan balasan atau ringkasan percakapan; usulan itu hanya dibaca petugas, dan petugas yang memutuskan apa yang dikirim. Kalau kamu menghubungkan WhatsApp lewat menu Akun di aplikasi atau di kasir depot (dengan mengirim pesan DAFTAR), kami mencatat persetujuanmu lalu mengirim kabar tentang pesanan, pembayaran, dan langgananmu ke nomor itu. Dasar pemrosesannya: percakapan untuk menjawab permintaan yang kamu kirim sendiri, dan pemberitahuan berdasarkan persetujuanmu. Balas STOP kapan saja untuk berhenti menerima pemberitahuan pesanan, promo, dan pesan susulan dari kami (kamu tetap bisa menulis kepada kami), dan kirim MULAI untuk menyalakannya lagi; pilihan 4 di menu hanya menghentikan promo dan pesan susulan dari tim layanan pelanggan. Kamu juga bisa memutus sambungan lewat tombol Putuskan di halaman Akun aplikasi. Percakapan yang 30 hari tanpa pesan dan tanpa tindakan petugas ditutup otomatis. Isi percakapan, termasuk ringkasan dari AI, dihapus 90 hari setelah percakapannya ditutup, dan nama profil WhatsApp-mu ikut dihapus kalau tidak ada percakapan lain yang masih berjalan atau baru ditutup. Usulan balasan dari AI dihapus 24 jam setelah dibuat kalau tidak dipakai, atau 7 hari setelah dipakai. Nomor beserta catatan percakapanmu dihapus setelah 12 bulan tanpa pesan apa pun dari atau ke nomormu, kecuali nomor yang pernah meminta berhenti: nomor itu tetap kami simpan supaya kami tidak menghubungimu lagi. Catatan tindakan petugas atas percakapan disimpan 24 bulan. Catatan pemberitahuan yang kami kirim disimpan 180 hari. Bukti persetujuan WhatsApp, termasuk kode DAFTAR yang kamu pakai, disimpan 3 tahun sejak catatan terakhirnya; kalau catatan terakhirnya adalah permintaan berhenti, catatan itu tetap kami simpan supaya kami tidak menghubungimu lagi. Penghapusan otomatis berjalan setiap hari, jadi data bisa bertahan sampai satu hari setelah jangka di atas. Penghapusan ini berlaku untuk salinan di sistem kami; salinan pesan di aplikasi WhatsApp dan di perangkatmu mengikuti pengaturan WhatsApp.',
    },
    {
      heading: 'Tujuan penggunaan',
      body: 'Data dipakai untuk memproses dan mengantar pesananmu, memverifikasi penyerahan (bukti pengantaran), memberi dukungan pelanggan, mengelola poin & rewards, serta memenuhi kewajiban hukum. Bukti pengantaran menjadi catatan sah bahwa pesanan telah diterima. Kode kampanye dipakai untuk mengukur promosi mana yang benar-benar mendatangkan pelanggan dan calon mitra.',
    },
    {
      heading: 'Dasar pemrosesan & persetujuan',
      body: 'Kami memproses data berdasarkan persetujuanmu (diberikan saat pendaftaran dan saat penerima menandatangani bukti pengantaran) dan untuk pelaksanaan pesananmu. Kamu dapat menarik persetujuan kapan saja, dengan konsekuensi kami mungkin tidak dapat melanjutkan layanan tertentu.',
    },
    {
      heading: 'Berbagi data & penerima pihak ketiga',
      body: 'Data pesananmu dibagikan kepada depot dan kurir yang menanganinya. Di luar itu ada penyedia yang menerima sebagian datamu karena merekalah yang memprosesnya untuk kami, dan inilah daftar lengkapnya. (1) BiznetGio NEO Object Storage (Jakarta dan Jawa Barat, Indonesia) menyimpan berkas gambar, yaitu foto dan tanda tangan bukti pengantaran, foto profil, foto bukti transfer, foto pendaftaran agen, dan foto absen karyawan, serta salinan cadangan basis data kami. Sejak kebijakan ini berlaku, salinan cadangan dienkripsi sebelum keluar dari server kami, dan kunci untuk membukanya tidak ada pada BiznetGio; salinan lama yang belum terenkripsi keluar dari daftar cadangan dalam 14 hari dan terhapus permanen dalam sekitar 45 hari. (2) Zenziva (Indonesia) menerima nomor teleponmu dan isi pesannya untuk mengirim kode OTP lewat SMS. (3) Google, lewat Firebase Cloud Messaging, menerima token perangkat aplikasi Android-mu beserta judul dan isi setiap notifikasi yang kami kirim — jadi kalimat seperti “Pesananmu sedang diantar” memang melewati server Google, dan Google memprosesnya di luar wilayah Indonesia. (4) Untuk notifikasi di peramban, layanan push milik pembuat peramban (Google untuk Chrome, Mozilla untuk Firefox, dan seterusnya) meneruskan pesan kami, tetapi isinya terenkripsi sehingga mereka hanya tahu ke perangkat mana pesan dikirim, bukan isinya. Notifikasi perangkat hanya berjalan kalau kamu mengizinkannya; mencabut izin itu menghentikan pengiriman token maupun teks notifikasi ke Google. (5) Sentry (server di Jerman, Uni Eropa) menerima laporan kesalahan aplikasi: pesan error, jejak kode tempat error terjadi, versi aplikasi, dan alamat halaman yang sedang dibuka tanpa bagian setelah tanda tanya. Rekaman layar (session replay) dan jejak langkah (breadcrumb) dimatikan, jadi isi layarmu — nama, alamat, nomor telepon — tidak ikut terkirim. Karena laporan dikirim dari perangkatmu, Sentry melihat alamat IP-mu sebagai pengirimnya. Ini berarti sebagian data teknismu diproses di luar wilayah Indonesia. (6) Backblaze (server di Amerika Serikat) menyimpan salinan cadangan kedua basis data dan berkas gambar kami, supaya datamu tidak hilang kalau penyedia pertama bermasalah. Salinan itu dienkripsi sebelum keluar dari server kami, dan kunci untuk membukanya tidak ada pada Backblaze. Salinan basis data di sana terhapus otomatis sekitar 60 hari setelah dibuat, dan salinan berkas gambar sekitar 13 bulan setelah dibuat. Ini berarti salinan cadangan yang terenkripsi disimpan di luar wilayah Indonesia. (7) Meta, lewat WhatsApp Business Platform, mengantarkan pesan WhatsApp antara kamu dan nomor WhatsApp Hydromart, termasuk kabar pesanan yang kami kirim, jadi Meta menerima nomor WhatsApp-mu, nama profil WhatsApp-mu, dan isi setiap pesan itu. Meta memprosesnya di luar wilayah Indonesia. (8) Anthropic (Amerika Serikat), penyedia AI, menerima sebagian percakapan WhatsApp-mu dengan tim layanan pelanggan, paling banyak 6 pesan terakhir, hanya saat petugas meminta usulan balasan atau ringkasan. Sebelum dikirim, nama profil WhatsApp-mu dan nama petugas disamarkan, serta nomor telepon, alamat email, nomor KTP, dan nomor kartu disaring; nama lain atau alamat yang kamu tulis sendiri di pesan bisa ikut terkirim. Anthropic memprosesnya di luar wilayah Indonesia. Tidak satu pun penerima di atas boleh memakai datamu untuk keperluannya sendiri, dan kami tidak menjual maupun menyewakan data pribadimu.',
    },
    {
      heading: 'Penyimpanan & retensi',
      // CA-3-07 dan CA-3-53: dua jenis data yang benar-benar kami simpan tidak pernah
      // disebut di sini sama sekali — foto bukti transfer yang diunggah pelanggan saat
      // membayar, dan data pemohon waralaba di formulir publik /waralaba. Keduanya sudah
      // berjalan sejak lama; yang hilang adalah kalimatnya. Keputusan pemilik 2026-09-02:
      // foto bukti transfer 12 bulan (sama dengan bukti pengantaran), pengajuan waralaba
      // yang ditolak 24 bulan.
      body: 'Data akun disimpan selama akunmu aktif. Bukti pengantaran (foto, tanda tangan, nama penerima, lokasi) disimpan maksimal 12 bulan sejak penyerahan, lalu dihapus otomatis. Berkas foto/tanda tangan di penyimpanan objek dihapus melalui aturan siklus-hidup bucket dengan jangka yang sama. Foto bukti transfer yang kamu unggah saat membayar disimpan maksimal 12 bulan sejak pembayaran, lalu berkasnya dihapus dari penyimpanan objek — catatan pembayarannya sendiri tetap disimpan sebagai catatan keuangan, tanpa fotonya. Kalau kamu mengajukan kemitraan waralaba lewat formulir publik, nama, nomor WhatsApp, dan titik lokasi calon depot yang kamu isi kami simpan untuk meninjau pengajuan itu; pengajuan yang ditolak dihapus paling lama 24 bulan sejak keputusannya. Kode kampanye di perangkatmu tersimpan sampai kamu menghapus data situs atau aplikasi; yang tercatat bersama akun atau pengajuanmu mengikuti umur akun atau pengajuan itu, dan ikut dihapus saat akunmu dihapus. Kalau kamu mengirim keluhan lewat menu bantuan, nomor telepon dan isi percakapannya dihapus 24 bulan setelah keluhannya selesai.',
    },
    {
      heading: 'Usia dan anak',
      // F-021 (UU PDP Pasal 25). Dicatat di buku persetujuan sebagai AGE_OR_GUARDIAN.
      body: 'Layanan kami ditujukan untuk orang berusia 18 tahun ke atas. Saat membuat akun, kamu menyatakan bahwa kamu berusia 18 tahun atau lebih, atau sudah mendapat izin orang tua atau wali, dan kami menyimpan pernyataan itu beserta waktu dan versi teksnya. Kami tidak meminta dokumen untuk memeriksanya. Kalau kamu orang tua atau wali dan mengetahui anakmu membuat akun tanpa izinmu, hubungi kami lewat kontak di bawah: setelah memastikan kamu orang tua atau walinya, kami menghapus akun itu.',
    },
    {
      heading: 'Kalau kamu agen',
      // F-018 dan F-019: foto pendaftaran agen (reseller_profiles.photoUrl), masa simpan `reseller_photos`.
      body: 'Kalau depot mendaftarkanmu sebagai agen, kami juga menyimpan depot asalmu, target bulananmu, harga khususmu, catatan depot, dan foto pendaftaranmu. Foto itu boleh foto toko atau KTP, dan dipakai untuk memastikan siapa yang berhak atas harga agen. Hanya petugas depot dan kantor pusat yang berwenang bisa membukanya, lewat tautan yang kedaluwarsa sendiri. Foto itu dihapus 30 hari setelah keagenanmu dihentikan.',
    },
    {
      heading: 'Kalau kamu karyawan, kurir, atau pengelola depot',
      // F-019. Sumber setiap angka: retention_policies di admin-service (hr_attendance_photos 90 hari,
      // hr_face_embeddings 30 hari, hr_employee_records 1825 hari, hr_audit_logs 730 hari, catatan gaji ikut
      // orders_transactions/FINANCIAL 10 tahun) dan attendance-photo-stamp.ts (OpenStreetMap).
      body: 'Bagian ini untuk akun kerja di Hydromart Ops. Pengendali data kepegawaianmu adalah perusahaan yang mempekerjakanmu: PT Indowater Air Minum, PT Hydromart Kelola Profesional, atau mitra waralaba pemilik depot tempatmu bekerja. Yang disimpan: identitas dan kontak (nama, nomor telepon, email, nomor KTP, tanggal lahir, alamat, kontak darurat), pekerjaan (jabatan, depot, jadwal, cuti, aset yang dipinjamkan, dokumen kepegawaian), pembayaran (upah, bonus, potongan, pinjaman, NPWP, BPJS, rekening bank), dan absen (foto, jam, serta titik lokasi saat absen). Untuk kurir, aplikasi juga membaca titik lokasi selama antaran terbuka dan aplikasinya dipakai, tidak di latar belakang. Data itu dipakai untuk menjalankan perjanjian kerja, membayar upah, dan memenuhi kewajiban pajak dan ketenagakerjaan. Foto absen dicap tanggal, jam, lokasi, dan peta. Untuk menggambar peta dan mencari alamatnya, server kami mengirim titik koordinat itu, tanpa nama atau nomormu, ke OpenStreetMap, yang memprosesnya di luar wilayah Indonesia. Pengenalan wajah hanya dipakai kalau perusahaan menyalakannya dan kamu menyetujuinya secara terpisah; saat itu foto absenmu diperiksa layanan pengenalan wajah BiznetGio NEO (Indonesia), dan kamu bisa mencabut persetujuannya. Foto absen dihapus setelah 90 hari. Data wajah dihapus saat persetujuannya dicabut, atau 30 hari setelah kamu berhenti. Berkas kepegawaian disimpan 5 tahun setelah kamu berhenti, lalu nama, kontak, nomor KTP, NPWP, BPJS, rekening, alamat, dokumen, dan catatan absennya dihapus. Catatan upah disimpan 10 tahun untuk pajak dan audit. Permintaan tentang data kepegawaian bisa disampaikan ke HRD atau lewat kontak di bawah.',
    },
    {
      heading: 'Catatan aktivitas',
      // 21 Desember 2026, keputusan pemilik: semua kegiatan dicatat (perubahan, membuka, mengunduh), uang, harga,
      // gaji dan hak akses 10 tahun, sisanya 2 tahun, dilihat hanya oleh Direktur, Kantor Pusat dan Super Admin.
      body: 'Demi keamanan data dan untuk memeriksa uang kalau ada selisih, sistem kami mencatat kegiatan di akun: apa yang dilakukan (misalnya memesan, mengubah alamat, atau mengganti nomor telepon), kapan, dari alamat internet (IP) mana, dan dari jenis perangkat apa. Untuk akunmu sebagai pelanggan, catatan hanya memuat jenis kegiatan, waktunya, alamat internet, jenis perangkat, dan nomor atau kode yang mengenali kejadiannya (misalnya nomor pesanan); isi yang kamu ketik, seperti nama, alamat, atau nomor telepon, tidak ikut disimpan. Akun kerja staf, kurir, dan pengelola depot dicatat lebih rinci: menambah, mengubah, menghapus, membuka, dan mengunduh data, dan untuk kurir titik lokasi saat bertugas. Catatan hanya bisa dilihat oleh orang yang berwenang: Direktur, Kantor Pusat, dan Super Admin; kepala depot dan atasannya hanya melihat perubahan di depotnya. Catatan disimpan 2 tahun. Catatan yang menyangkut uang, harga, gaji, dan hak akses disimpan 10 tahun karena dibutuhkan untuk pemeriksaan keuangan dan hukum.',
    },
    {
      heading: 'Keamanan',
      body: 'Kode OTP dan token sesi disimpan dalam bentuk hash, koneksi dienkripsi (HTTPS), dan akses data dibatasi berdasarkan peran. Tidak ada sistem yang 100% aman, namun kami menerapkan langkah wajar untuk melindungi datamu.',
    },
    {
      heading: 'Hak kamu',
      body: 'Kamu berhak meminta salinan data pribadimu, memperbaikinya, membatasi pemakaiannya, meminta penghapusannya, menarik persetujuan, serta mengajukan keberatan atas pemrosesan tertentu. Salinan, pembatasan, dan penghapusan bisa kamu ajukan sendiri lewat Akun › Data pribadi saya; untuk hak lainnya, hubungi kami lewat kontak di bawah. Kami menjawab paling lambat 3x24 jam sejak permintaanmu diterima. Salinan datamu memuat akun, alamat, persetujuan, langganan, pengantaran, pesanan, pembayaran, dan poinmu. Kalau pemakaiannya dibatasi, datamu hanya dipakai untuk melayani pesanan dan pembayaranmu serta memenuhi kewajiban hukum: promo berhenti, dan kamu tidak masuk daftar telepon tindak lanjut maupun penilaian pelanggan yang mungkin berhenti memesan. Kamu bisa mengakhiri pembatasan itu sendiri kapan saja.',
    },
    {
      heading: 'Kontak',
      body: 'Pertanyaan atau permintaan terkait data pribadi: privacy@hydromart-digital.com, atau lewat surat ke PT Indowater Air Minum, Jl. KH Noer Ali No. 1B, Jakasampurna, Bekasi Barat, Bekasi 17145. Permintaan tentang data WhatsApp-mu juga bisa lewat email itu; kami meneruskannya ke PT Hydromart Kelola Profesional.',
    },
  ],
};
