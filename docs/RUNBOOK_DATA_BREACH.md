# Data pribadi bocor, atau mungkin bocor

UU PDP (UU 27/2022) Pasal 46 memberi waktu **3 x 24 jam** untuk memberi tahu orang yang datanya bocor dan
lembaganya, secara tertulis. Aturan pelaksananya, PP 33/2026 (berlaku 16 Januari 2027), menghitungnya sejak kebocoran
"diketahui secara pasti, patut, dan wajar", dan itu dibaca dari catatan kita sendiri (Pasal 114). Kita memakai hitungan
yang lebih ketat: sejak pertama kali kita **tahu**, bukan sejak penyelidikan selesai. Karena itu catat jam tahu paling
dulu, sebelum hal lain.

Pakai halaman ini saat salah satu terjadi:

- orang yang tidak berhak melihat, menyalin, mengubah, atau menghapus data pelanggan, karyawan, atau pelamar;
- data itu terkirim ke orang yang salah, atau bisa dibuka siapa saja (tautan, bucket, repo);
- penyedia yang menyimpan data kita (server, penyimpanan foto, SMS, WhatsApp) melapor diserang. Mereka wajib melapor
  pada kesempatan pertama (PP 33/2026 Pasal 118);
- data hilang dan tidak bisa dipulihkan.

Ragu? Mulai saja. Menutup catatan yang ternyata bukan kebocoran tidak merugikan siapa pun.

## Siapa melakukan apa

| Peran | Siapa | Tugas |
| --- | --- | --- |
| Pemimpin | petugas jaga di [RUNBOOK_ONCALL.md](RUNBOOK_ONCALL.md) | menghentikan kebocoran, mengumpulkan bukti, mengisi catatan |
| Pemutus | direktur perusahaan | memutuskan apakah pemberitahuan dikirim, dan menandatanganinya |
| Penasihat hukum | yang ditunjuk direktur | menilai apakah Pasal 46 berlaku, memeriksa surat |
| Penghubung pelanggan | kepala layanan pelanggan | mengirim surat, menjawab lewat privacy@hydromart-digital.com |

Pemutus tidak terjawab dalam 12 jam? Siapkan suratnya sambil terus menghubungi. Pada jam ke-60 surat harus sudah
siap kirim.

## Jam 0 sampai 4: catat dan hentikan

1. Buat catatan kejadian **di luar repo** (repo ini publik). Isi: jam tahu dalam WIB, siapa yang tahu, dari mana.
   Catatan ini wajib dan nanti disampaikan ke lembaga (PP 33/2026 Pasal 116), jadi tulis juga keputusan dan jamnya.
2. Hentikan jalannya, tanpa menghapus jejak:
   - akun staf dipakai orang lain: nonaktifkan akunnya di halaman staf, semua sesinya ikut berakhir;
   - kunci atau rahasia bocor: [RUNBOOK_SECRET_ROTATION.md](RUNBOOK_SECRET_ROTATION.md);
   - rilis terakhir penyebabnya: `bash scripts/rollback.sh`;
   - satu alamat menyedot data: blokir di firewall VPS;
   - berkas terbuka untuk umum: tutup aksesnya, jangan hapus berkasnya.
3. Simpan bukti sebelum terhapus sendiri. Log container dan catatan Prometheus hanya bertahan beberapa hari:

   ```bash
   # DC: lihat RUNBOOK_INCIDENTS.md bagian 0. Isinya data pribadi: di luar folder repo, dan hanya akun ini yang bisa membaca.
   (umask 077; $DC logs --since 72h --no-color gateway auth customer > ~/kejadian-$(date +%F).log)
   ```

   Lalu ekspor layar Audit (`/hq/audit`) untuk orang dan jam yang dicurigai. Simpan keduanya bersama catatan tadi.

**Jangan** menghapus log, memulihkan database, atau memasang ulang server sebelum buktinya disalin.

## Jam 4 sampai 24: ukur

Jawab lima pertanyaan ini di catatan. "Belum tahu" adalah jawaban yang sah, asal ditulis.

1. Data apa saja? (nama, nomor, alamat, titik lokasi, foto wajah, foto KTP, gaji, rekening)
2. Milik siapa, dan berapa orang? Simpan daftar nomor mereka untuk pengiriman surat.
3. Dari kapan sampai kapan, dan lewat mana?
4. Apakah sudah disalin atau hanya bisa dibuka? Apa buktinya?
5. Apa kerugian yang mungkin bagi mereka? (penipuan lewat telepon, pencurian identitas, keselamatan di rumah)

Data biometrik (foto wajah untuk absen), data anak, dan data keuangan pribadi adalah data **spesifik** (Pasal 4). Kalau salah satunya ikut, anggap
dampaknya tinggi.

Kebocoran di penyedia: minta jawaban **tertulis** atas lima pertanyaan yang sama. Mereka pemroses, kita pengendali,
jadi kewajiban memberi tahu tetap di kita walau penyebabnya di sana (Pasal 51).

## Jam 24 sampai 72: putuskan dan kirim

1. Pemutus dan penasihat hukum menentukan: Pasal 46 berlaku atau tidak. Tulis alasannya, **juga bila tidak**.
2. Berlaku: kirim surat A ke setiap orang yang terdampak dan surat B ke lembaga. Lembaga pelindungan data belum
   dibentuk saat halaman ini ditulis (Desember 2026); sampai ada, tujuannya Kementerian Komunikasi dan Digital.
   Periksa lagi alamatnya pada hari kejadian.
3. Kebocoran yang mengganggu layanan publik atau berdampak serius bagi masyarakat luas: umumkan juga (Pasal 46
   ayat 3), di situs dan aplikasi.
4. Belum semua diketahui pada jam ke-72? Kirim apa yang sudah pasti, lalu susulkan sisanya. Terlambat lebih buruk
   daripada belum lengkap.
5. Simpan bukti kirim: jam, saluran, dan daftar penerima.

### Surat A: untuk orang yang datanya bocor

> **Pemberitahuan tentang data pribadi Anda**
>
> Yth. [nama],
>
> Pada [tanggal, jam WIB] kami mengetahui bahwa data pribadi Anda di Hydromart [dilihat/disalin/terbuka] oleh pihak
> yang tidak berhak.
>
> **Data yang terungkap:** [sebutkan satu per satu, misalnya nama, nomor telepon, alamat].
> **Yang tidak terungkap:** [misalnya kode OTP dan data kartu, yang tidak kami simpan].
> **Kapan dan bagaimana:** [dari kapan sampai kapan, lewat apa, dalam bahasa sehari-hari].
> **Yang sudah kami lakukan:** [dihentikan jam berapa, apa yang diperbaiki].
> **Yang bisa Anda lakukan:** jangan berikan kode OTP kepada siapa pun, termasuk yang mengaku dari Hydromart. Kami
> tidak pernah memintanya. [langkah lain sesuai datanya]
>
> Pertanyaan, atau ingin data Anda dihapus: [nama narahubung data pribadi], privacy@hydromart-digital.com.
>
> Kami minta maaf atas kejadian ini.
>
> [nama dan jabatan penanda tangan, nama perusahaan]

### Surat B: untuk lembaga

> **Pemberitahuan kegagalan pelindungan data pribadi (UU 27/2022 Pasal 46)**
>
> 1. Pengendali: [nama perusahaan, alamat, penanggung jawab]. Narahubung data pribadi: [nama, telepon, surel]
> 2. Waktu diketahui: [tanggal, jam WIB]. Waktu kejadian: [dari, sampai]
> 3. Data pribadi yang terungkap: [jenis, tandai yang spesifik]. Jumlah subjek data: [angka atau perkiraan]
> 4. Bagaimana terungkapnya: [uraian singkat]
> 5. Penanganan dan pemulihan: [yang sudah dilakukan, yang sedang berjalan, tanggal selesai]
> 6. Pemberitahuan ke subjek data: [tanggal, saluran, jumlah]
> 7. Pemroses yang terlibat: [nama penyedia, atau tidak ada]
>
> Informasi yang belum lengkap akan disusulkan pada [tanggal].

Narahubung wajib tertulis di kedua surat (PP 33/2026 Pasal 114 ayat 4).

## Sesudahnya

- Lengkapi catatan kejadian dengan lima hal dari PP 33/2026 Pasal 116, lalu sampaikan ke lembaga: data yang
  dilindungi, uraian kejadian, akibatnya bagi orang yang datanya bocor dan bagi perusahaan, penanganan yang telah,
  sedang, dan akan dilakukan, serta kapan setiap pemberitahuan dikirim.
- Dalam 14 hari: tulis penyebab dan satu perubahan yang membuatnya tidak bisa terulang. Kerjakan perubahannya.
- Simpan catatan, bukti, dan surat minimal 5 tahun, di tempat privat.

## Latihan, satu jam, sekali setahun

Pakai kejadian karangan: "Jumat 21:00, seorang kepala depot kehilangan ponsel yang masih masuk. Senin pagi
ketahuan 400 data pelanggan dibuka dari ponsel itu."

- [ ] Jam tahu tercatat, dan jam ke-72 dihitung dengan benar (menit 5)
- [ ] Akun dinonaktifkan dan buktinya ditemukan di layar Audit (menit 20)
- [ ] Lima pertanyaan terjawab (menit 35)
- [ ] Surat A dan B terisi penuh, termasuk narahubung, tanpa kurung siku tersisa (menit 55)
- [ ] Yang membingungkan dicatat, dan halaman ini diperbaiki (menit 60)
