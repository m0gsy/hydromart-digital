// Fase E6 — server errors a person actually reads.
//
// Domain errors carry a machine code beside their English sentence (`AllExceptionsFilter`
// puts both in the envelope). Until now only the sentence reached the screen, so a
// customer signing in under `lang="id"` was told "No account is registered with this
// phone number." Keyed by code rather than by screen: one server error means one thing
// wherever it surfaces, and a screen should not have to know the code exists.
//
// Only codes listed here are replaced. Anything else keeps whatever the server said —
// several services already answer in Indonesian, and overriding those would be a
// regression dressed as a translation.
export const errors = {
  byCode: {
    AUTH_CUSTOMER_NOT_FOUND: 'Nomor ini belum terdaftar.',
    AUTH_INVALID_PHONE: 'Nomor HP Indonesia tidak valid. Contoh: 081234567890.',
    AUTH_PHONE_TAKEN: 'Nomor ini sudah terdaftar. Silakan masuk.',
    AUTH_EMAIL_TAKEN: 'Email ini sudah dipakai akun lain.',
    AUTH_OTP_INVALID: 'Kode verifikasi salah.',
    AUTH_OTP_EXPIRED: 'Kode verifikasi sudah kedaluwarsa. Minta kode baru.',
    AUTH_OTP_MAX_ATTEMPTS: 'Terlalu banyak percobaan. Minta kode baru.',
    AUTH_PHONE_CHANGE_PROOF_REQUIRED: 'Isi juga kode dari nomor lama.',
    AUTH_OLD_PHONE_CODE_INVALID: 'Kode dari nomor lama salah atau sudah kedaluwarsa.',
    AUTH_TOTP_INVALID: 'Kodenya salah atau sudah pernah dipakai. Tunggu kode berikutnya di aplikasi autentikator.',
    AUTH_TOTP_LOCKED: 'Terlalu banyak kode autentikator yang salah. Coba lagi 15 menit lagi.',
    AUTH_AGE_STATEMENT_REQUIRED:
      'Centang dulu pernyataan bahwa kamu berusia 18 tahun atau lebih, atau sudah diizinkan orang tua atau wali.',
    PDP_ALREADY_RESTRICTED: 'Pemakaian datamu sudah dibatasi.',
    PDP_PROMOTIONS_WHILE_RESTRICTED:
      'Pemakaian datamu sedang dibatasi, jadi promo tetap mati. Akhiri pembatasannya dulu di Data pribadi saya.',
    AUTH_OTP_COOLDOWN: 'Kode baru bisa diminta sebentar lagi. Cek SMS yang sudah masuk dulu.',
    AUTH_OTP_UNDELIVERABLE: 'Kode belum bisa dikirim sekarang. Coba lagi.',
    AUTH_ACCOUNT_PENDING_VERIFICATION:
      'Nomor ini sudah terdaftar tapi belum diverifikasi. Kami kirim ulang kodenya.',
    AUTH_ACCOUNT_NOT_ACTIVE: 'Akun ini tidak aktif. Hubungi dukungan Hydromart.',
    AUTH_NOT_STAFF:
      'Nomor ini belum terdaftar sebagai staf Hydromart. Minta HR mengecek nomor HP kamu di data karyawan.',
    AUTH_STAFF_ACCOUNT:
      'Nomor ini terdaftar sebagai akun staf. Silakan masuk lewat aplikasi Hydromart Ops.',
    /*
     * CA-3-36. Satu entri untuk dua sumber. Setiap layanan Nest sudah memetakan HTTP 429 ke
     * kode ini lewat `all-exceptions.filter.ts`; gerbangnya adalah middleware express mentah
     * yang melewati filter itu, jadi 429-nya keluar tanpa kode dan pembaca berbahasa
     * Indonesia melihat literal Inggris "Too many requests" — paling sering di layar OTP,
     * karena di sanalah pembatasnya paling ketat.
     */
    RATE_LIMITED: 'Terlalu banyak permintaan. Tunggu sebentar, lalu coba lagi.',
    RATE_LIMITED_OTP:
      'Terlalu banyak permintaan kode. Tunggu sebentar, lalu minta kode lagi.',
    // The server already answers this one in Indonesian; it is listed so the English
    // dictionary has somewhere to put its own sentence, not to translate anything.
    ORDER_CATALOG_UNAVAILABLE: 'Katalog produk sedang sibuk. Tunggu sebentar, lalu coba lagi.',
    // A 22003 overflow, any service (AllExceptionsFilter).
    NUMBER_OUT_OF_RANGE: 'Angka yang dimasukkan terlalu besar. Periksa lagi isiannya.',
    INVENTORY_QUANTITY_OUT_OF_RANGE: 'Jumlah stok terlalu besar. Periksa lagi angka yang dimasukkan.',
    CUSTOMER_ADDRESS_NOT_FOUND: 'Alamat ini sudah tidak ada. Muat ulang daftar alamat.',
    CUSTOMER_ADDRESS_LIMIT: 'Daftar alamat sudah penuh. Hapus satu alamat dulu.',
    CUSTOMER_PRIMARY_ADDRESS_CONFLICT: 'Alamat utama baru saja diubah. Coba lagi.',
    ORDER_OUT_OF_SERVICE_AREA: 'Alamat ini di luar jangkauan semua depot kami.',
    ORDER_DEPOT_UNAVAILABLE: 'Depot itu sedang tidak tersedia. Pilih depot lain, atau coba lagi nanti.',
    // The server names the product by its id, so this is the sentence for a screen that cannot
    // look the id up. Checkout can, and says which product (order.checkout.stockShortNamed).
    ORDER_INSUFFICIENT_STOCK:
      'Stok sebagian barang di depot belum cukup. Kurangi jumlahnya atau coba lagi nanti.',
    ORDER_PRODUCT_UNAVAILABLE:
      'Salah satu produk di keranjangmu sudah tidak tersedia. Hapus produk itu, lalu coba lagi.',
    // Staff meet this one too (a screen that only undoes a wrong input), so no "hubungi depot".
    ORDER_NOT_CANCELLABLE: 'Pesanan ini sudah diproses lebih jauh, jadi tidak bisa dibatalkan lagi.',
    ORDER_NOT_REVIEWABLE: 'Pesanan ini belum bisa diulas. Ulasan dibuka setelah pesanan tiba.',
    // Voucher refusals the promo service words in English. The ones it already words in
    // Indonesian (wrong depot, not for this product, app only…) are left to say their own.
    // The minimum spend is only inside the English sentence, not in a field of its own, so this
    // one cannot name the amount.
    VOUCHER_NOT_FOUND: 'Voucher tidak ditemukan. Periksa lagi kodenya.',
    VOUCHER_INACTIVE: 'Voucher ini sudah tidak aktif.',
    VOUCHER_NOT_STARTED: 'Voucher ini belum berlaku.',
    VOUCHER_EXPIRED: 'Voucher ini sudah kedaluwarsa.',
    VOUCHER_MIN_SPEND: 'Belanjamu belum mencapai minimum untuk voucher ini.',
    VOUCHER_USAGE_EXCEEDED: 'Kuota voucher ini sudah habis.',
    VOUCHER_CUSTOMER_LIMIT: 'Kamu sudah memakai voucher ini sebanyak batas maksimalnya.',
    VOUCHER_BUDGET_EXHAUSTED: 'Anggaran diskon voucher ini sudah habis.',
  },
  // E3: a detail screen opened without its `?id=` used to build a URL with a hole in it
  // and show the server's 404, which reads as "this record was deleted" rather than
  // "you arrived here without naming one".
  missingRouteId: 'Halaman ini dibuka tanpa data yang diperlukan. Kembali lalu pilih ulang.',
  // Sesi tersimpan di perangkat tapi belum dibuka pemiliknya (prompt sidik jari/PIN dibatalkan).
  sessionLocked: 'Sesi belum dibuka. Buka dengan sidik jari atau PIN untuk melanjutkan.',
  // J1: the same four failures on staff screens, which have no city picker to fall back on.
  // The customer wording lives in `home.location` and keeps its "atau pilih kota" way out.
  geo: {
    denied: 'Akses lokasi ditolak. Izinkan lokasi untuk aplikasi ini di Setelan, lalu coba lagi.',
    unavailable: 'Lokasi tidak bisa didapat. Nyalakan Lokasi/GPS di perangkat, lalu coba lagi.',
    timeout: 'Sinyal lokasi belum ketemu. Coba lagi di tempat yang lebih terbuka.',
    unsupported: 'Perangkat ini tidak mendukung lokasi.',
    mocked: 'Lokasi palsu terdeteksi. Matikan aplikasi GPS palsu (fake GPS), lalu coba lagi.',
  },
  // FTR-012: what the offline queue writes onto a job it could not send.
  offline: {
    staleDepot:
      'Anda sudah dipindahkan ke depot lain. Catatan ini dibuat untuk depot sebelumnya dan tidak bisa dikirim; hapus lalu catat ulang.',
    sendFailed: 'Gagal mengirim',
  },
  address: {
    required: 'Lengkapi semua kolom yang wajib diisi.',
    latitudeRange: 'Titik peta tidak valid: lintang harus antara -90 dan 90.',
    longitudeRange: 'Titik peta tidak valid: bujur harus antara -180 dan 180.',
  },
};
