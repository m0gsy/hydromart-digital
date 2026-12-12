# SOP video (Hydromart, Buku I karyawan depot)

Satu video 9:16 per SOP (62 SOP), dibuat dengan Remotion dari teks Buku Panduan 100 SOP.

```bash
npm install
node scripts/parse-sop.mjs <buku-panduan.pdf>   # PDF -> data/sops.json (butuh pdftotext)
# naskah lisan per SOP: data/scripts/NNN.json (aturan: data/SCRIPT_GUIDE.md)
node scripts/check-scripts.mjs                  # validasi naskah
node scripts/build-registry.mjs                 # daftar komposisi
ELEVENLABS_API_KEY=sk_... ELEVENLABS_VOICE_ID=<id> scripts/tts-all.sh   # suara + durasi adegan (data/timings)
node scripts/render.mjs [NNN ...]               # -> out/SOP-NNN.mp4
npm run studio                                  # pratinjau
```

- Durasi adegan mengikuti panjang suara (`data/timings`); tanpa suara dipakai perkiraan kata per detik.
- `remotion.config.ts` dan `scripts/render.mjs` menunjuk path Chromium sandbox; hapus di mesin biasa.
- Remotion butuh lisensi untuk perusahaan >3 orang: lihat remotion.dev/docs/license.
