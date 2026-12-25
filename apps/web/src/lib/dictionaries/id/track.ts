// #34 — public "lacak pesanan" page. Standalone, loaded directly (like franchise.ts), not
// through the main id.ts aggregator: this screen is reached with no session and no app
// shell, the same way /waralaba is.
export const track = {
  title: 'Lacak Pesanan',
  noToken: 'Tidak ada nomor lacak',
  noTokenBody: 'Link ini tidak lengkap. Minta link lacak yang baru dari depot.',
  notFound: 'Link tidak ditemukan',
  notFoundBody:
    'Link ini sudah tidak berlaku, atau salah ketik. Minta link lacak yang baru dari depot.',
  eta: 'Perkiraan tiba sekitar {time}',
  deliveredBy: 'Diantar oleh {name}',
  history: 'Riwayat status',
  // HD-4: the QRIS pay card of a WhatsApp order.
  qrisTitle: 'Bayar dengan QRIS',
  qrisBody: 'Scan QRIS depot ini, bayar {amount}, lalu unggah foto bukti bayarnya di sini.',
  qrisAlt: 'QRIS depot',
  proofPick: 'Unggah bukti bayar',
  proofUploading: 'Mengunggah…',
  proofSent:
    'Bukti bayar terkirim. Depot memeriksa pembayaranmu lalu menerima pesanan. Salah foto? Balas chat WhatsApp Hydromart dan ketik 4 untuk CS.',
  proofKept:
    'Pesanan sudah dibatalkan. Bukti bayarmu tersimpan; balas chat WhatsApp Hydromart dan ketik 4 untuk CS supaya dana dikembalikan.',
  proofFailed: 'Bukti bayar belum terkirim. Coba lagi.',
};
