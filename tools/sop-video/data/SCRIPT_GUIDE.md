# Menulis naskah video SOP (data/scripts/NNN.json)

Sumber isi: `data/sops.json` (entri dengan `no` yang sama). Contoh gaya & skema: `data/scripts/001.json`, `011.json`, `017.json` — baca ketiganya dulu.

Aturan:
- SETIA pada SOP. Jangan menambah aturan, angka, atau klaim yang tidak ada di sumber. Boleh meringkas.
- Bahasa lisan Indonesia yang santai tapi tegas, seperti senior depot yang mengajari rekan kerja. Bukan bahasa dokumen, bukan kaku, tanpa slogan kosong.
- `hook` (1-2 kalimat): kenapa SOP ini penting + "Ini SOP <nomor>, <judul>." `hookTts` = versi ejaan suara (nomor dieja: 001 -> "nol nol satu", 058 -> "nol lima delapan").
- `steps`: maksimal 8 langkah. Jika SOP asli punya >8 langkah, gabungkan yang berdekatan. Tiap langkah:
  - `t`: judul 2-5 kata (tampil besar di layar).
  - `say`: 1-3 kalimat, 15-45 kata, bahasa lisan. Tampil sebagai subtitle.
  - `tts` (opsional, hanya bila `say` memuat singkatan/angka yang bisa salah dibaca): ejaan untuk suara. Contoh: TDS -> "T D S", pH -> "P H", UV -> "yu vi", UF -> "yu ef", CCTV -> "C C T V", PET -> "pet", WA -> "WhatsApp", 6 bulan -> "enam bulan", 2 kali -> "dua kali", jam 10.00 -> "jam sepuluh". Kata Hydromart tetap "Hydromart".
  - `icon`: salah satu dari: galon, drop, hands, check, cross, stop, clipboard, truck, tank, phone, plus, shirt, clock, eye. Boleh "utama+lencana", lencana hanya check/cross/stop/plus, mis. "galon+check", "galon+cross". Pilih ikon yang paling masuk akal; variasikan, jangan semua clipboard.
- `warn` (opsional, hanya jika SOP punya PERHATIAN/larangan/pengendalian penting): `{t, say, icon:"stop", tts?}`. `t` maks 5 kata.
- `outro`: `{t, say, items, tts?}`; `items` 3-4 butir pendek (maks 3 kata) dari "catatan/laporan wajib"/bukti; `say` menyebut apa yang dicatat lalu ditutup dengan satu kalimat pendek khas (mis. "Hydromart, halal dan higienis."), variasikan.
- Jangan menyebut harga, merek, atau nomor SOP lain yang tidak ada di sumber.
- Keluaran: hanya file JSON valid (UTF-8), tanpa komentar. Nama file `data/scripts/<no>.json`.
