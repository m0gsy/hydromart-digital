// "Ambil sendiri" in the Ops console: the queue badge and the counter handover panel.
// Customer-facing words live in ./pickup.ts.
export const pickupOps = {
  badge: 'AMBIL SENDIRI',
  /** How a pick-up reads where the console names an order's channel (inline, like "kasir" / "aplikasi"). */
  channel: 'ambil sendiri',
  /** The daily export's column for it. */
  exportColumn: 'Ambil sendiri',

  /* The handover panel in the order sheet. */
  title: 'Serahkan pesanan',
  readOnly:
    'Pesanan ini diambil sendiri oleh pelanggan. Penyerahannya dilakukan petugas kasir depot.',
  checking: 'Memeriksa pembayaran…',
  unrecordedTitle: 'Pembayaran belum tercatat',
  unrecordedNote:
    'Pesanan ini sudah diserahkan, tetapi belum ada pembayaran yang tercatat. Catat pembayarannya di sini.',
  partialTitle: 'Barang sudah diserahkan, pembayaran belum tercatat',
  partialHint:
    'Pesanan sudah selesai. Tinggal mencatat uangnya: coba lagi. Kalau tetap gagal, tutup lalu buka pesanan ini lagi.',

  emptiesLabel: 'Galon kosong dibawa',
  emptiesHint:
    'Berapa galon kosong yang dibawa pelanggan sekarang? Isi 0 kalau tidak ada. Paling banyak {max}.',
  emptiesInvalid: 'Isi bilangan bulat dari 0 sampai {max}.',

  paid: 'Sudah dibayar. Tidak ada uang yang perlu diterima.',
  pendingNote:
    'Pembayaran {method} masih menunggu konfirmasi. Konfirmasi atau tandai gagal di panel pembayaran di atas, lalu periksa lagi.',
  recheck: 'Periksa lagi',

  total: 'Total',
  method: 'Cara bayar',
  cash: 'Tunai',
  chooseMethod: 'Pilih cara bayar dulu: Tunai, QRIS, atau Transfer.',
  methodOffHint: 'Metode yang mati belum diatur depot. Isi QRIS atau rekening di halaman Depot.',
  qrisAlt: 'Kode QRIS depot untuk dipindai pelanggan',
  accountHolder: 'a.n. {name}',
  cashReceived: 'Uang tunai diterima',
  cashShort: 'Kurang {amount}.',
  stillShort: 'Masih kurang',
  change: 'Kembalian',

  handoverAction: 'Serahkan',
  recordAction: 'Catat pembayaran',
  retryAction: 'Coba catat lagi',
  confirmTitle: 'Serahkan pesanan?',
  confirmMessage: 'Serahkan pesanan {order} ke pelanggan sekarang? Pesanan akan ditandai selesai.',
  recordConfirmTitle: 'Catat pembayaran?',
  recordConfirmMessage: 'Catat pembayaran {method} sebesar {amount} untuk pesanan {order}?',
  handedOver: 'Pesanan {order} diserahkan.',
  handedOverPaid: 'Pesanan {order} diserahkan, pembayaran tercatat.',
  paymentRecorded: 'Pembayaran {order} tercatat.',

  noShift: 'Buka shift kasir dulu di halaman Kasir, lalu coba lagi.',
  statusChanged:
    'Status pesanan sudah berubah, mungkin sudah diserahkan atau dibatalkan. Tutup lalu buka lagi pesanan ini.',
  handoverFailed: 'Pesanan belum bisa diserahkan. Coba lagi.',
  paymentFailed: 'Pembayaran belum bisa dicatat. Coba lagi.',
};
