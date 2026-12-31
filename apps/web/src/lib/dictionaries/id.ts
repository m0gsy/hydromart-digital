// Bahasa Indonesia — default locale + source of truth for the key shape.
// Shared chrome (nav/account/common) lives inline; each screen area is a
// fragment under ./id/*. en.ts mirrors this exact shape (type Dictionary).
import { home } from './id/home';
import { shop } from './id/shop';
import { order } from './id/order';
import { profile } from './id/profile';
import { auth } from './id/auth';
import { help } from './id/help';
import { notifications } from './id/notifications';
import { agen } from './id/agen';
import { onboarding } from './id/onboarding';
import { review } from './id/review';
import { subscriptions } from './id/subscriptions';
import { ops } from './id/ops';
import { dashboard } from './id/dashboard';
import { dashA } from './id/dashA';
import { dashB } from './id/dashB';
import { dashC } from './id/dashC';
import { driver } from './id/driver';
import { hq } from './id/hq';
import type { insight } from './id/insight';
import { franchise } from './id/franchise';
import { customerFix } from './id/customerFix';
import { pickup } from './id/pickup';
import { pickupOps } from './id/pickupOps';
import { courierFix } from './id/courierFix';
import { hqFix } from './id/hqFix';
import { opsFix } from './id/opsFix';
import { closing } from './id/closing';
import { mgrFix } from './id/mgrFix';
import { hrFix } from './id/hrFix';
import { settings } from './id/settings';
import { errors } from './id/errors';
import { labels } from './id/labels';
import type { wa } from './id/wa';

export const id = {
  nav: {
    home: 'Beranda',
    shop: 'Belanja',
    orders: 'Pesanan',
    account: 'Akun',
    cart: 'Keranjang',
    signIn: 'Masuk',
    ops: 'Operasi',
  },
  account: {
    consents: {
      title: 'Persetujuan data',
      body: 'Rekaman apa yang kamu setujui dan kapan. Persetujuan wajib tidak bisa dicabut selama akun aktif — untuk berhenti sepenuhnya, ajukan hapus akun di atas.',
      mandatory: 'Wajib',
      never: 'Belum pernah ditanyakan',
      since: 'Sejak {date}',
      saved: 'Persetujuan diperbarui.',
      saveError: 'Gagal memperbarui persetujuan.',
      purpose: {
        TERMS: 'Syarat & ketentuan layanan',
        PRIVACY: 'Kebijakan privasi & pemrosesan data',
        MARKETING: 'Promo dan penawaran',
        AGE_OR_GUARDIAN: 'Pernyataan usia 18 tahun atau izin orang tua/wali',
        RESTRICTION: 'Pembatasan pemakaian data',
      },
    },
    devices: {
      revokeThis: 'Keluar dari sini',
      title: 'Perangkat & sesi',
      body: 'Setiap perangkat yang masih bisa masuk ke akunmu. Keluarkan satu, atau semuanya sekaligus kalau ponselmu hilang.',
      thisDevice: 'Perangkat ini',
      unknownDevice: 'Perangkat tidak dikenali',
      since: 'Masuk {date}',
      expires: 'Berlaku sampai {date}',
      revoke: 'Keluarkan',
      revoked: 'Perangkat dikeluarkan.',
      revokeError: 'Gagal mengeluarkan perangkat.',
      logoutAll: 'Keluar dari semua perangkat',
      logoutAllConfirm: 'Semua perangkat, termasuk yang ini, akan diminta masuk lagi. Lanjutkan?',
      loggedOutAll: 'Semua perangkat dikeluarkan.',
      logoutAllError: 'Gagal keluar dari semua perangkat.',
      empty: 'Tidak ada sesi aktif.',
      loadError: 'Gagal memuat daftar perangkat.',
    },
    consentHistory: {
      title: 'Riwayat persetujuan',
      show: 'Lihat riwayat',
      hide: 'Sembunyikan riwayat',
      granted: 'Disetujui',
      withdrawn: 'Ditarik',
      version: 'versi {v}',
      via: 'lewat {source}',
      empty: 'Belum ada keputusan tercatat.',
      loadError: 'Gagal memuat riwayat persetujuan.',
    },
    // F-035: recorded as said when "Setuju" is pressed (auth-service recordScreenAcceptance).
    // Changing what it states changes what the consent ledger claims.
    consentPrompt: {
      title: 'Persetujuan kamu',
      why: 'Akunmu belum punya catatan persetujuan, jadi kami perlu menanyakannya sekali.',
      statement:
        'Dengan menekan Setuju, kamu menyatakan berusia 18 tahun atau lebih, atau sudah mendapat izin orang tua atau wali, dan menyetujui ',
      laterNote:
        'Belum sempat membaca? Pilih Nanti saja. Akun dan pesananmu tetap berjalan, dan kami tanya lagi saat aplikasi dibuka berikutnya.',
      agree: 'Setuju',
      later: 'Nanti saja',
      saveError: 'Persetujuanmu belum tersimpan. Coba lagi.',
    },
    consentPending: {
      title: 'Syarat & kebijakan sudah diperbarui',
      body: 'Persetujuanmu tercatat pada teks versi lama. Yang berlaku sekarang versi {v} — silakan baca, lalu setujui ulang kalau kamu setuju.',
      unenforced:
        'Ini pemberitahuan saja. Akunmu tetap aktif dan pesananmu tetap sah meski kamu tidak menyetujui ulang — tidak ada yang diblokir, diturunkan, atau dikeluarkan.',
      accept: 'Setujui teks terbaru',
    },
    privacyData: {
      title: 'Data pribadi saya',
      body: 'Kamu berhak meminta salinan data yang kami simpan, membatasi pemakaiannya, atau meminta akun dihapus. Setiap permintaan ditinjau kantor pusat dulu, paling lambat 3x24 jam sejak dikirim (UU PDP No. 27/2022).',
      deadline: 'Dijawab paling lambat {date}',
      overdue: 'Lewat batas 3x24 jam',
      requestExport: 'Minta salinan data',
      requestDelete: 'Minta hapus akun',
      requestRestrict: 'Batasi pemakaian data',
      restrictConfirm:
        'Setelah disetujui, datamu hanya dipakai untuk melayani pesanan, pembayaran, dan kewajiban hukum. Promo dan telepon tindak lanjut berhenti. Kamu bisa mengakhirinya kapan saja di sini. Lanjutkan?',
      restricted:
        'Pemakaian datamu dibatasi sejak {date}. Datamu hanya dipakai untuk melayani pesanan, pembayaran, dan kewajiban hukum: tanpa promo, telepon tindak lanjut, atau penilaian pelanggan.',
      endRestriction: 'Akhiri pembatasan',
      restrictionEnded: 'Pembatasan berakhir. Promo tetap mati sampai kamu menyalakannya lagi.',
      deleteConfirm:
        'Akun dan identitasmu dihapus permanen setelah disetujui. Riwayat pembayaran tetap disimpan tanpa identitas karena kewajiban pajak. Lanjutkan?',
      submitted: 'Permintaan terkirim. Kantor pusat akan meninjau.',
      submitError: 'Gagal mengirim permintaan.',
      empty: 'Belum ada permintaan.',
      download: 'Unduh salinan data',
      downloadError: 'Gagal mengunduh salinan data.',
      type: { EXPORT: 'Salinan data', DELETE: 'Hapus akun', RESTRICT: 'Batasi pemakaian data' },
      status: {
        PENDING: 'Menunggu ditinjau',
        IN_PROGRESS: 'Sedang diproses',
        COMPLETED: 'Selesai',
        REJECTED: 'Ditolak',
      },
    },
    title: 'Akun & pengaturan',
    profile: 'Profil',
    orders: 'Pesanan saya',
    addresses: 'Alamat',
    rewards: 'Rewards & poin',
    ops: 'Dashboard operasi',
    language: 'Bahasa',
    logout: 'Keluar',
    guestTitle: 'Masuk ke akunmu',
    guestBody: 'Masuk untuk melihat pesanan, alamat, dan poin rewards-mu.',
    version: 'Hydromart v{v}',
    // The line under the name on /account: the tier word (labels.tier) after "member".
    memberTier: 'Member {tier}',
    nav: {
      profile: 'Profil',
      authenticator: 'Autentikator web AI',
      addresses: 'Alamat',
      payments: 'Pembayaran',
      orders: 'Pesanan',
      rewards: 'Rewards',
      favorites: 'Favorit',
      referral: 'Ajak teman',
      prefs: 'Notifikasi',
    },
    profileCard: {
      title: 'Profil',
      edit: 'Ubah',
      save: 'Simpan',
      cancel: 'Batal',
      name: 'Nama lengkap',
      phone: 'Nomor HP',
      email: 'Email',
      emailOptional: '(opsional)',
      photoTooBig: 'Foto melebihi 5MB.',
      // H16: the first screen in the app that has ever asked for a date of birth.
      birthdate: 'Tanggal lahir',
      birthdateHint: 'Opsional. Dipakai untuk hadiah ulang tahun; bisa dikosongkan kapan saja.',
      emailEmpty: 'Belum diisi',
      saved: 'Profil diperbarui.',
      saveError: 'Gagal menyimpan profil.',
    },
    payments: {
      title: 'Metode pembayaran',
      add: 'Tambah',
      empty: 'Belum ada metode tersimpan.',
      default: 'Aktif',
      makeDefault: 'Jadikan utama',
      delete: 'Hapus',
      sheetTitle: 'Tambah metode pembayaran',
      type: 'Jenis',
      label: 'Nama',
      labelHint: 'mis. GoPay, BCA',
      masked: 'Nomor akhir',
      maskedHint: 'Opsional, mis. ••••4821',
      save: 'Simpan',
      addError: 'Gagal menyimpan metode.',
      defaultError: 'Gagal menjadikan metode ini utama.',
      removeError: 'Gagal menghapus metode ini.',
    },
    addressesCard: {
      title: 'Alamat tersimpan',
      manage: 'Kelola',
      add: 'Tambah alamat',
      empty: 'Belum ada alamat tersimpan.',
      primary: 'Utama',
    },
    prefs: {
      title: 'Preferensi',
      // F6: dua keadaan yang dulu tidak punya kalimat, karena tombolnya tidak pernah
      // benar-benar bertanya ke perangkat.
      push: {
        title: 'Notifikasi pesanan',
        body: 'Update status antar & kurir.',
        unsupported: 'Perangkat ini tidak mendukung notifikasi.',
        denied: 'Notifikasi diblokir. Izinkan Hydromart di setelan perangkat, lalu coba lagi.',
        failed: 'Gagal mendaftarkan perangkat untuk notifikasi. Coba lagi.',
      },
      // F1b: berhenti dari info promo TANPA ikut mematikan update pesanan. Dua hal berbeda,
      // dan menggabungkannya berarti pelanggan yang cuma tidak mau dipromosikan harus ikut
      // membutakan dirinya dari status antar.
      marketing: {
        title: 'Info promo & penawaran',
        body: 'Kabar diskon dari depotmu. Matikan kapan saja.',
      },
      // F1: kunci email/whatsapp DIHAPUS bersama toggle-nya — dua kanal yang tidak ada di
      // sistem ini. Jangan dihidupkan lagi tanpa transport yang benar-benar mengirim.
      saveError: 'Gagal menyimpan preferensi.',
    },
    languageBody: 'Bahasa aplikasi',
    theme: 'Tema',
    themeBody: 'Tampilan terang atau gelap',
    theme_light: 'Terang',
    theme_dark: 'Gelap',
    theme_system: 'Sistem',
  },
  common: {
    confirm: 'Konfirmasi',
    // Title for the shared confirm dialog when the screen has no better one of its own.
    // Deliberately not a question: the question is the message under it.
    confirmTitle: 'Konfirmasi tindakan',
    // Label above the reason box in the same dialog. Four screens used to ask for this
    // through `window.prompt`, which cannot be translated at all.
    reason: 'Alasan',
    cancel: 'Batal',
    close: 'Tutup',
    done: 'Selesai',
    back: 'Kembali',
    retry: 'Coba lagi',
    loading: 'Memuat…',
    somethingWrong: 'Ada yang tidak beres',
    // A lookup that fills a control, not the page. Deliberately not 'kosong': an empty
    // dropdown and a dropdown that could not be asked are opposite answers.
    loadFailed: 'Gagal dimuat.',
    // Used by the HQ order queue's assign-depot failure; without it the screen printed
    // the key itself at the user.
    error: 'Ada yang tidak beres.',
    // The four answers `api.ts` gives when the server said nothing usable. They lived as
    // English literals inside that module — reached by every screen, translated by none —
    // and the OTP screen showed "Cannot reach the server" under `lang="id"` the first time
    // a phone lost signal.
    netUnreachable: 'Tidak bisa menghubungi server. Periksa koneksimu lalu coba lagi.',
    netTimeout: 'Server terlalu lama menjawab. Coba lagi.',
    netTooMany: 'Terlalu banyak permintaan. Tunggu sebentar lalu coba lagi.',
    netFailed: 'Permintaan gagal ({status}).',
    // Daftar yang berhenti di halaman pertama tampak persis sama dengan daftar yang memang
    // pendek. Dua angka ini yang membedakannya, dan tombolnya yang menyelesaikannya.
    loadMore: 'Muat lebih banyak',
    shownOfTotal: 'Menampilkan {shown} dari {total}',
  },
  home,
  shop,
  order,
  profile,
  auth,
  help,
  notifications,
  agen,
  onboarding,
  review,
  subscriptions,
  ops,
  dashboard,
  dashA,
  dashB,
  dashC,
  driver,
  hq,
  // Only the titles every route can show (footer, /account, the app bar) — and the one
  // place they are written. The documents themselves, 13 KB of legal text, are imported by
  // their pages, and the privacy sheet loads its body on demand, as the terms already do
  // (audit F-5): merged here they rode along on every route, the courier's /driver
  // included, and pushed its transfer budget for no reader.
  // Short form: the full deletion title does not fit a footer row.
  privacy: { title: 'Kebijakan Privasi' },
  deleteAccount: { navLabel: 'Hapus Akun' },
  franchise,
  customerFix,
  pickup,
  pickupOps,
  courierFix,
  hqFix,
  opsFix,
  closing,
  mgrFix,
  hrFix,
  settings,
  errors,
  labels,
};

/**
 * The insight dashboard's strings are NOT in `id`: they ship as their own chunk, fetched by
 * `useInsightStrings` when the dashboard opens, because every other route would otherwise carry
 * them in the shared bundle. `en` is a lazy chunk already, so it holds them inline.
 */
export type Dictionary = typeof id & { insight: typeof insight; wa: typeof wa };
