// "Ambil sendiri" — an app order the customer collects at a depot instead of having it delivered.
// Customer-facing copy: the checkout choice, the depot picker, and how an order reads once it is
// placed. The Ops console's own words live in ./pickupOps.ts.
export const pickup = {
  /** What the customer calls each order status: a courier is never coming for these. */
  status: {
    CREATED: 'Menunggu depot menerima',
    CONFIRMED: 'Siap diambil',
    COMPLETED: 'Sudah diambil',
    CANCELLED: 'Dibatalkan',
    VOIDED: 'Dibatalkan di kasir',
  },
  mode: {
    title: 'Cara terima pesanan',
    delivery: 'Diantar',
    deliveryHint: 'Kurir mengantar ke alamatmu',
    pickup: 'Ambil sendiri',
    pickupHint: 'Ambil di depot, tanpa ongkir',
  },
  checkout: {
    depotRow: 'Depot pengambilan',
    depotPick: 'Pilih depot',
    sheetTitle: 'Pilih depot pengambilan',
    sheetHint: 'Hanya depot yang melayani ambil sendiri yang tampil. Pesanan bisa dibuat saat depot buka.',
    noDepots: 'Belum ada depot yang melayani ambil sendiri.',
    loadError: 'Daftar depot gagal dimuat.',
    away: '{km} km',
    collectorTitle: 'Yang mengambil',
    collectorName: 'Nama pengambil',
    collectorPhone: 'Nomor HP pengambil',
    collectorRequired: 'Isi nama dan nomor HP pengambil.',
    payCounter: 'Bayar di kasir saat ambil',
    payCounterHint: 'Tunai, QRIS, atau transfer langsung di depot.',
    payAheadHint: 'Bayar dulu dari aplikasi, depot mengecek buktinya.',
    noShipping: 'Tanpa ongkir',
    at: 'Ambil di {name}',
    holdNote: 'Setelah depot menerima, pesananmu ditahan {hours} jam. Lewat itu dibatalkan otomatis.',
    closedNow: '{name} sedang tutup. Pesanan ambil sendiri bisa dibuat saat depot buka.',
    freeShipping: 'Voucher gratis ongkir hanya berlaku untuk pesanan yang diantar.',
    chooseDepot: 'Pilih depot pengambilan dulu.',
    collectHint: 'Sebutkan nomor pesanan di kasir saat mengambil.',
    depositNote:
      'Titipan yang dicatat depot saat galon diserahkan, dikembalikan saat galon kembali. Belum termasuk dalam total yang dibayar.',
  },
  order: {
    badge: 'Ambil sendiri',
    pickAt: 'Ambil di',
    directions: 'Buka di peta',
    callDepot: 'Hubungi depot',
    holdUntil: 'Ambil sebelum {time}',
    holdAfter: 'Pesanan ditahan {hours} jam sejak depot menerimanya.',
    bringNumber: 'Sebutkan nomor pesanan {order} di kasir.',
    payAtCounter: 'Kamu membayar di kasir saat mengambil.',
    progress: {
      placed: 'Dipesan',
      ready: 'Siap diambil',
      done: 'Sudah diambil',
    },
    banner: {
      CREATED: 'Depot sedang memeriksa pesananmu',
      CONFIRMED: 'Pesananmu siap diambil di depot',
      COMPLETED: 'Pesanan sudah kamu ambil',
    },
    payAheadTitle: 'Mau bayar dulu? Boleh juga di kasir',
    successBody:
      'Pesananmu sudah masuk ke depot. Setelah depot menerimanya, datang dan sebutkan nomor pesananmu. Kalau depot belum menerimanya dalam sekitar satu jam, pesanan dibatalkan otomatis.',
  },
};
